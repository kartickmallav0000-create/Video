require("dotenv").config();
const express = require("express");
const { TelegramClient } = require("telegram");
const { StringSession } = require("telegram/sessions");
const { NewMessage } = require("telegram/events");
const { google } = require("googleapis");
const stream = require("stream");
const { GoogleGenerativeAI } = require("@google/generative-ai");

const app = express();
app.use(express.json());
const PORT = process.env.PORT || 3000;

// ==========================================
// 1. TELEGRAM CREDENTIALS (from .env)
// ==========================================
const apiId = Number(process.env.TELEGRAM_API_ID);
const apiHash = process.env.TELEGRAM_API_HASH;
const stringSession = new StringSession(process.env.TELEGRAM_STRING_SESSION);

// ==========================================
// 2. GOOGLE CREDENTIALS (Drive & YouTube)
// ==========================================
const CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const REDIRECT_URI = "https://developers.google.com/oauthplayground";
const REFRESH_TOKEN = process.env.GOOGLE_REFRESH_TOKEN;

// Initialize Google OAuth2 Client
const oauth2Client = new google.auth.OAuth2(
  CLIENT_ID,
  CLIENT_SECRET,
  REDIRECT_URI,
);
oauth2Client.setCredentials({ refresh_token: REFRESH_TOKEN });

// Initialize Drive and YouTube Clients (must be AFTER oauth2Client is created)
const drive = google.drive({ version: "v3", auth: oauth2Client });
const youtube = google.youtube({ version: "v3", auth: oauth2Client });

// ==========================================
// 3. GEMINI API SETUP
// ==========================================
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// Models are tried in this order. If one is overloaded (503) or rate-limited (429),
// the script retries it, then moves on to the next model.
const GEMINI_MODELS = [
  "gemini-flash-latest",
  "gemini-flash-lite-latest",
  "gemini-3.1-flash-lite",
];

// true  = if Gemini fails completely, SKIP the video (it stays in Drive for the next run)
// false = upload anyway using the video caption as the title
const SKIP_IF_NO_METADATA = true;

// How long to wait before retrying a skipped video (same run, same video only)
const RETRY_WAIT_MINUTES = 10;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function generateWithRetry(prompt) {
  for (const modelName of GEMINI_MODELS) {
    const model = genAI.getGenerativeModel({ model: modelName });

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const result = await model.generateContent(prompt);
        return result.response.text();
      } catch (error) {
        console.warn(
          `Gemini ${modelName} failed (attempt ${attempt}/3, status ${error.status})`,
        );
        const retryable = error.status === 503 || error.status === 429;
        if (!retryable) break; // e.g. 404: skip straight to the next model
        if (attempt < 3) await sleep(attempt * 5000); // wait 5s, then 10s
      }
    }
  }
  throw new Error("All Gemini models failed");
}

async function generateYouTubeMetadata(rawCaption) {
  try {
    const prompt = `
        Write a highly engaging YouTube Shorts title and description based on this raw video caption: "${rawCaption}"
        
        Rules:
        1. Title must be under 80 characters, catchy, and include emojis.
        2. Description should be 2-3 sentences summarizing the value, followed by 5 relevant hashtags.
        3. Do not include the word "Wealth" in the output.
        
        Format the response exactly like this:
        TITLE: [Your Title]
        DESCRIPTION: [Your Description]
        `;

    const text = await generateWithRetry(prompt);

    // Extract the title and description using basic string splitting
    const titleMatch = text.match(/TITLE:\s*(.*)/);
    const descMatch = text.match(/DESCRIPTION:\s*([\s\S]*)/);

    return {
      // YouTube rejects titles longer than 100 characters
      title: titleMatch
        ? titleMatch[1].trim().substring(0, 100)
        : "Must Watch! 🔥",
      description: descMatch ? descMatch[1].trim() : "#shorts #viral",
    };
  } catch (error) {
    console.error("Gemini API Error:", error.message);
    if (SKIP_IF_NO_METADATA) return null;
    // Fallback: use the video's own caption instead of a generic title
    return {
      title: rawCaption.substring(0, 80) || "Amazing Video 🔥",
      description: "#shorts #trending",
    };
  }
}

// ==========================================
// 4. TELEGRAM CLIENT SETUP
// ==========================================
// Initialize Telegram Client with ISP-bypass settings
const client = new TelegramClient(stringSession, apiId, apiHash, {
  connectionRetries: 10,
  requestRetries: 10,
  timeout: 60000,
  useWSS: true,
});

// Boot Sequence & Event Listener
client.addEventHandler(
  async (event) => {
    const message = event.message;

    if (message.media) {
      console.log("Media detected! Downloading into server memory...");

      let fileName = `${new Date().toLocaleDateString("en-IN").replace(/\//g, "-")}.mp4`;
      let rawCaption = message.message || "";

      if (rawCaption) {
        let text = rawCaption
          .replace(/^.*?[-—–]/s, "")
          .replace(/Wealth/gi, "")
          .trim()
          .split(/\s{2,}/)[0];
        const sanitizedTitle = text
          .replace(/[\\/:*?"<>|]/g, "")
          .replace(/\n/g, " ")
          .substring(0, 240)
          .trim();
        if (sanitizedTitle) fileName = `${sanitizedTitle}.mp4`;
      }

      try {
        currentJob = { progress: 10, status: "Starting Telegram download..." };

        // 1. Download from Telegram
        const buffer = await client.downloadMedia(message, {
          progressCallback: (downloaded, total) => {
            if (total) {
              const percent = Math.round(
                (Number(downloaded) / Number(total)) * 40,
              );
              currentJob = {
                progress: 10 + percent,
                status: "Downloading video from Telegram...",
              };
            }
          },
        });

        if (buffer) {
          currentJob = {
            progress: 50,
            status: "Preparing Google Drive upload...",
          };
          console.log("Download complete. Streaming to Google Drive...");

          // FIX: Use PassThrough stream to explicitly signal the end of the file to Google
          const bufferStream = new stream.PassThrough();
          bufferStream.end(buffer);

          // 2. Upload to Google Drive
          const driveResponse = await drive.files.create(
            {
              requestBody: {
                name: fileName,
                parents: [process.env.GOOGLE_DRIVE_FOLDER_ID],
              },
              media: {
                mimeType: "video/mp4",
                body: bufferStream,
              },
              fields: "id",
            },
            {
              onUploadProgress: (evt) => {
                const percent = Math.round(
                  (evt.bytesRead / buffer.length) * 49,
                );
                const uploadedMB = (evt.bytesRead / 1024 / 1024).toFixed(1);

                // Let the UI know it's just waiting for Google's final response
                if (percent >= 49) {
                  currentJob = {
                    progress: 99,
                    status: `Finalizing on Google servers... (${uploadedMB} MB)`,
                  };
                } else {
                  currentJob = {
                    progress: 50 + percent,
                    status: `Streaming to Google Drive... (${uploadedMB} MB)`,
                  };
                }
              },
            },
          );

          // 3. Final Success
          currentJob = {
            progress: 100,
            status: "✅ Saved successfully to Google Drive!",
          };
          console.log(
            `✅ Uploaded to Google Drive! File ID: ${driveResponse.data.id}`,
          );
        }
      } catch (error) {
        currentJob = { progress: 0, status: "❌ Error processing pipeline." };
        console.error("Error processing pipeline:", error);
      }
    }
  },
  new NewMessage({ chats: ["iggram_bot"] }),
);
// ==========================================
// 5. EXPRESS ROUTES
// ==========================================
// Global variable to track live progress
let currentJob = { progress: 0, status: "Idle" };

// Serve the frontend page
app.get("/", (req, res) => {
  res.sendFile(__dirname + "/index.html");
});

// Send live progress status to the frontend
app.get("/upload-status", (req, res) => {
  res.json(currentJob);
});

// Handle the link submitted from the frontend
app.post("/send-telegram", async (req, res) => {
  try {
    const { link } = req.body;

    if (!link) {
      return res.status(400).send("No link provided.");
    }

    if (!client.connected) {
      console.log("Client not connected yet. Connecting now...");
      await client.connect();
    }

    // Start the progress tracker
    currentJob = { progress: 10, status: "Sending link to Telegram bot..." };

    await client.sendMessage("iggram_bot", {
      message: link,
    });

    res.send("✅ Sent to bot! Check the UI for Drive upload progress.");
  } catch (error) {
    // Reset tracker on error
    currentJob = { progress: 0, status: "❌ Error connecting to Telegram." };
    console.error("Telegram API Error:", error);
    res.status(500).send("Error sending message to Telegram.");
  }
});
app.get("/upload-youtube", async (req, res) => {
  try {
    console.log("Searching for new videos in Google Drive...");

    const driveRes = await drive.files.list({
      q: `'${process.env.GOOGLE_DRIVE_FOLDER_ID}' in parents and mimeType='video/mp4' and trashed=false`,
      fields: "files(id, name, parents)",
      orderBy: "createdTime asc",
      pageSize: 2,
    });

    const files = driveRes.data.files;
    if (!files || files.length === 0) {
      console.log("No new videos found.");
      return res.send("No new videos found in Google Drive to upload.");
    }

    console.log(`Found ${files.length} video(s) to upload.`);
    const uploadedFiles = [];

    // Helper function to calculate exact IST publish times
    const getPublishTime = (index) => {
      const now = new Date();
      const formatter = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
      let [year, month, day] = formatter.format(now).split("-");

      if (index === 0) {
        // FIRST VIDEO: Schedule for 07:00 IST today
        let targetDate = new Date(`${year}-${month}-${day}T07:00:00+05:30`);
        if (targetDate < now) {
          targetDate = new Date(now.getTime() + 30 * 60 * 1000);
        }
        return targetDate.toISOString();
      } else if (index === 1) {
        // SECOND VIDEO: Schedule for 19:00 IST today
        let targetDate = new Date(`${year}-${month}-${day}T19:00:00+05:30`);
        if (targetDate < now) {
          targetDate = new Date(now.getTime() + 30 * 60 * 1000);
        }
        return targetDate.toISOString();
      }
    };

    // Uploads ONE video. Returns true on success, false if Gemini failed
    // (in that case the video stays in Drive, untouched).
    const processVideo = async (video, i) => {
      console.log(`\n--- Processing: ${video.name} ---`);

      const rawCaption = video.name.replace(".mp4", "");
      console.log("Generating YouTube metadata with Gemini...");
      const ytMetadata = await generateYouTubeMetadata(rawCaption);

      if (!ytMetadata) {
        console.log("⚠️ Gemini failed for this video. It stays in Drive.");
        return false;
      }

      const fileStream = await drive.files.get(
        { fileId: video.id, alt: "media" },
        { responseType: "stream" },
      );

      // i is the video's slot number: 0 = 07:00 IST, 1 = 19:00 IST
      const publishAtISO = getPublishTime(i);
      const friendlyTime = new Date(publishAtISO).toLocaleString("en-IN", {
        timeZone: "Asia/Kolkata",
      });

      console.log(
        `Uploading to YouTube Shorts... (Scheduled for ${friendlyTime})`,
      );
      const ytResponse = await youtube.videos.insert({
        part: "snippet,status",
        requestBody: {
          snippet: {
            title: ytMetadata.title,
            description: ytMetadata.description,
            tags: ytMetadata.description.match(/#[\w]+/g) || [
              "#shorts",
              "#viral",
            ],
            categoryId: "22",
          },
          status: {
            privacyStatus: "private", // Must remain 'private' for scheduling to work
            publishAt: publishAtISO,
            selfDeclaredMadeForKids: false,
          },
        },
        media: { body: fileStream.data },
      });

      console.log(
        `✅ Uploaded to YouTube! Link: https://youtu.be/${ytResponse.data.id}`,
      );

      // Move the file to the "Uploaded" folder
      const previousParents = video.parents.join(",");
      await drive.files.update({
        fileId: video.id,
        addParents: process.env.GOOGLE_DRIVE_UPLOADED_FOLDER_ID,
        removeParents: previousParents,
        fields: "id, parents",
      });

      console.log(`✅ Moved ${video.name} to the Uploaded folder in Drive.`);
      uploadedFiles.push(`${video.name} (Scheduled: ${friendlyTime})`);
      return true;
    };

    // First pass: try every video, remember the ones Gemini failed on
    const skipped = [];
    for (let i = 0; i < files.length; i++) {
      const ok = await processVideo(files[i], i);
      if (!ok) skipped.push({ video: files[i], slot: i });
    }

    // Second pass: wait, then retry ONLY the skipped videos (same video, same slot)
    if (skipped.length > 0) {
      console.log(
        `\n⏳ ${skipped.length} video(s) skipped. Waiting ${RETRY_WAIT_MINUTES} minutes, then retrying only those...`,
      );
      await sleep(RETRY_WAIT_MINUTES * 60 * 1000);

      for (const { video, slot } of skipped) {
        const ok = await processVideo(video, slot);
        if (!ok) {
          console.log(
            `❌ Still failed: ${video.name}. It stays in Drive for the next run.`,
          );
        }
      }
    }

    res.send(
      `✅ Success! Uploaded and moved: <br>${uploadedFiles.join("<br>")}`,
    );
  } catch (error) {
    console.error("YouTube Upload Error:", error);
    res.status(500).send("Error uploading to YouTube. Check terminal.");
  }
});

app.listen(PORT, () => {
  console.log(`Server is running at http://localhost:${PORT}`);
});
