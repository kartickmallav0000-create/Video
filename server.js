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
// 1. CREDENTIALS & INITIALIZATION
// ==========================================
// Telegram
const apiId = Number(process.env.TELEGRAM_API_ID);
const apiHash = process.env.TELEGRAM_API_HASH;
const stringSession = new StringSession(process.env.TELEGRAM_STRING_SESSION);

// Google OAuth2 (Drive & YouTube)
const oauth2Client = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  "https://developers.google.com/oauthplayground"
);
oauth2Client.setCredentials({ refresh_token: process.env.GOOGLE_REFRESH_TOKEN });

const drive = google.drive({ version: "v3", auth: oauth2Client });
const youtube = google.youtube({ version: "v3", auth: oauth2Client });

// Gemini
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
const GEMINI_MODELS = [
  "gemini-flash-latest",
  "gemini-flash-lite-latest",
  "gemini-3.1-flash-lite",
];

// Global variable to track live progress
let currentJob = { progress: 0, status: "Idle" };

// ==========================================
// 2. HELPER FUNCTIONS
// ==========================================
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function generateWithRetry(prompt) {
  for (const modelName of GEMINI_MODELS) {
    const model = genAI.getGenerativeModel({ model: modelName });
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const result = await model.generateContent(prompt);
        return result.response.text();
      } catch (error) {
        console.warn(`Gemini ${modelName} failed (attempt ${attempt}/3, status ${error.status})`);
        const retryable = error.status === 503 || error.status === 429;
        if (!retryable) break; 
        if (attempt < 3) await sleep(attempt * 5000);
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
    
    const titleMatch = text.match(/TITLE:\s*(.*)/);
    const descMatch = text.match(/DESCRIPTION:\s*([\s\S]*)/);

    return {
      title: titleMatch ? titleMatch[1].trim().substring(0, 100) : "Must Watch! 🔥",
      description: descMatch ? descMatch[1].trim() : "#shorts #viral",
    };
  } catch (error) {
    console.error("Gemini API Error:", error.message);
    return {
      title: rawCaption.substring(0, 80) || "Amazing Video 🔥",
      description: "#shorts #trending",
    };
  }
}

async function waitForProcessingAndCheck(videoId) {
  let attempts = 0;
  while (attempts < 10) {
    await sleep(30000); 
    try {
      const res = await youtube.videos.list({ part: "status", id: videoId });
      if (res.data.items && res.data.items.length > 0) {
        const status = res.data.items[0].status;
        if (status.uploadStatus === "rejected" || status.uploadStatus === "failed") {
          return { safe: false, reason: status.rejectionReason };
        }
        if (status.uploadStatus === "processed") {
          return { safe: true };
        }
      }
    } catch (error) {
        // Ignore transient errors and keep polling
    }
    attempts++;
  }
  return { safe: true }; 
}

// Meta (IG & FB) Upload Pipeline
async function uploadToMeta(fileId, metadata) {
  const baseUrl = process.env.RENDER_EXTERNAL_URL || "https://video-6zeq.onrender.com";
  const videoUrl = `${baseUrl}/stream/${fileId}`;
  
  const token = process.env.META_ACCESS_TOKEN;
  const igId = process.env.IG_ACCOUNT_ID;
  const fbId = process.env.FB_PAGE_ID;
  const caption = `${metadata.title}\n\n${metadata.description}`;

  // Instagram Reel Upload
  try {
    console.log("Starting Instagram Reel upload...");
    const igInitRes = await fetch(`https://graph.facebook.com/v20.0/${igId}/media`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ media_type: 'REELS', video_url: videoUrl, caption: caption, access_token: token })
    });
    const igInit = await igInitRes.json();
    
    if (igInit.id) {
      let status = 'IN_PROGRESS';
      let attempts = 0;
      while (status !== 'FINISHED' && status !== 'ERROR' && attempts < 15) {
        await sleep(10000); 
        const igStatusRes = await fetch(`https://graph.facebook.com/v20.0/${igInit.id}?fields=status_code&access_token=${token}`);
        const igStatus = await igStatusRes.json();
        status = igStatus.status_code || 'ERROR';
        attempts++;
      }
      
      if (status === 'FINISHED') {
        const igPubRes = await fetch(`https://graph.facebook.com/v20.0/${igId}/media_publish`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ creation_id: igInit.id, access_token: token })
        });
        const igPub = await igPubRes.json();
        if (igPub.id) console.log(`✅ Instagram Reel published! (ID: ${igPub.id})`);
      } else {
        console.log("❌ IG processing timed out or failed.", status);
      }
    }
  } catch (error) { 
      console.error("IG Error:", error.message); 
  }

  // Facebook Reel Upload
  try {
    console.log("Starting Facebook Reel upload...");
    const fbInitRes = await fetch(`https://graph.facebook.com/v20.0/${fbId}/video_reels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ upload_phase: 'start', access_token: token })
    });
    const fbInit = await fbInitRes.json();
    
    if (fbInit.video_id) {
      const ruploadRes = await fetch(`https://rupload.facebook.com/video-upload/${fbInit.video_id}`, {
        method: 'POST',
        headers: { 'Authorization': `OAuth ${token}`, 'file_url': videoUrl }
      });
      
      if (ruploadRes.ok) {
        const fbFinishRes = await fetch(`https://graph.facebook.com/v20.0/${fbId}/video_reels`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ upload_phase: 'finish', video_id: fbInit.video_id, video_state: 'PUBLISHED', description: caption, access_token: token })
        });
        const fbFinish = await fbFinishRes.json();
        if (fbFinish.success) console.log("✅ Facebook Reel published!");
      }
    }
  } catch (error) { 
      console.error("FB Error:", error.message); 
  }
}

// ==========================================
// 3. TELEGRAM CLIENT SETUP
// ==========================================
const client = new TelegramClient(stringSession, apiId, apiHash, {
  connectionRetries: 10,
  requestRetries: 10,
  timeout: 60000,
  useWSS: true,
});

client.addEventHandler(async (event) => {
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

      const buffer = await client.downloadMedia(message, {
        progressCallback: (downloaded, total) => {
          if (total) {
            const percent = Math.round((Number(downloaded) / Number(total)) * 40);
            currentJob = {
              progress: 10 + percent,
              status: "Downloading video from Telegram...",
            };
          }
        },
      });

      if (buffer) {
        currentJob = { progress: 50, status: "Preparing Google Drive upload..." };
        console.log("Download complete. Streaming to Google Drive...");

        const bufferStream = new stream.PassThrough();
        bufferStream.end(buffer);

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
              const percent = Math.round((evt.bytesRead / buffer.length) * 49);
              const uploadedMB = (evt.bytesRead / 1024 / 1024).toFixed(1);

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
          }
        );

        currentJob = { progress: 100, status: "✅ Saved successfully to Google Drive!" };
        console.log(`✅ Uploaded to Google Drive! File ID: ${driveResponse.data.id}`);
      }
    } catch (error) {
      currentJob = { progress: 0, status: "❌ Error processing pipeline." };
      console.error("Telegram Download/Drive Upload Error:", error);
    }
  }
}, new NewMessage({ chats: ["iggram_bot"] }));

// ==========================================
// 4. EXPRESS ROUTES
// ==========================================
app.get("/", (req, res) => {
  res.sendFile(__dirname + "/index.html");
});

app.get("/upload-status", (req, res) => {
  res.json(currentJob);
});

app.get("/queue-count", async (req, res) => {
  try {
    const driveRes = await drive.files.list({
      q: `'${process.env.GOOGLE_DRIVE_FOLDER_ID}' in parents and mimeType='video/mp4' and trashed=false`,
      fields: "files(id)", 
    });
    res.json({ count: driveRes.data.files ? driveRes.data.files.length : 0 });
  } catch (error) { 
      res.status(500).json({ count: 0 }); 
  }
});

app.post("/send-telegram", async (req, res) => {
  try {
    const { link } = req.body;
    if (!link) return res.status(400).send("No link provided.");

    if (!client.connected) {
      console.log("Client not connected yet. Connecting now...");
      await client.connect();
    }

    currentJob = { progress: 10, status: "Sending link to Telegram bot..." };
    await client.sendMessage("iggram_bot", { message: link });
    res.send("✅ Sent to bot! Check the UI for Drive upload progress.");
  } catch (error) {
    currentJob = { progress: 0, status: "❌ Error connecting to Telegram." };
    console.error("Telegram API Error:", error);
    res.status(500).send("Error sending message to Telegram.");
  }
});

// Stream route for Meta to download the video on the fly
app.get("/stream/:fileId", async (req, res) => {
  try {
    const fileStream = await drive.files.get(
      { fileId: req.params.fileId, alt: "media" },
      { responseType: "stream" }
    );
    res.setHeader("Content-Type", "video/mp4");
    fileStream.data.pipe(res);
  } catch (error) {
    console.error("Stream error:", error.message);
    res.status(500).send("Error streaming video.");
  }
});

// Core Upload Pipeline Route (YouTube + Meta + Folder Management)
app.get("/upload-youtube", async (req, res) => {
  try {
    let uploadedSuccessfully = false;
    let videosTried = 0;
    
    while (!uploadedSuccessfully && videosTried < 3) {
      const driveRes = await drive.files.list({
        q: `'${process.env.GOOGLE_DRIVE_FOLDER_ID}' in parents and mimeType='video/mp4' and trashed=false`,
        fields: "files(id, name, parents)", 
        orderBy: "createdTime asc", 
        pageSize: 1,
      });

      const files = driveRes.data.files;
      if (!files || files.length === 0) {
          return res.send("No videos left in queue.");
      }

      const video = files[0];
      videosTried++;

      const rawCaption = video.name.replace(".mp4", "");
      const ytMetadata = await generateYouTubeMetadata(rawCaption);
      
      const fileStream = await drive.files.get(
          { fileId: video.id, alt: "media" }, 
          { responseType: "stream" }
      );

      const now = new Date();
      const formatter = new Intl.DateTimeFormat("en-CA", { 
          timeZone: "Asia/Kolkata", 
          year: "numeric", 
          month: "2-digit", 
          day: "2-digit" 
      });
      let [year, month, day] = formatter.format(now).split("-");
      let targetDate = new Date(`${year}-${month}-${day}T07:00:00+05:30`);
      
      if (targetDate < now) {
          targetDate = new Date(now.getTime() + 30 * 60 * 1000);
      }

      const ytResponse = await youtube.videos.insert({
        part: "snippet,status",
        requestBody: {
          snippet: { 
              title: ytMetadata.title, 
              description: ytMetadata.description, 
              categoryId: "22" 
          },
          status: { 
              privacyStatus: "private", 
              publishAt: targetDate.toISOString(), 
              selfDeclaredMadeForKids: false 
          },
        },
        media: { body: fileStream.data },
      });

      const check = await waitForProcessingAndCheck(ytResponse.data.id);
      const previousParents = video.parents.join(",");

      if (!check.safe) {
        console.log(`❌ YouTube rejected video. Reason: ${check.reason}`);
        await youtube.videos.delete({ id: ytResponse.data.id });
        
        console.log("Moving file to Copyrighted Content folder...");
        await drive.files.update({
          fileId: video.id,
          addParents: process.env.GOOGLE_DRIVE_COPYRIGHT_FOLDER_ID,
          removeParents: previousParents,
          fields: "id, parents",
        });
        
        // Loop continues to try the next video in the queue
      } else {
        console.log("✅ Passed YouTube checks! Now pushing to Meta...");
        
        // Push to IG & FB
        await uploadToMeta(video.id, ytMetadata);

        console.log("Moving file to Uploaded folder...");
        await drive.files.update({
          fileId: video.id,
          addParents: process.env.GOOGLE_DRIVE_UPLOADED_FOLDER_ID,
          removeParents: previousParents,
          fields: "id, parents",
        });

        uploadedSuccessfully = true;
        return res.send(`✅ Success! Uploaded to YT, FB, and IG: ${video.name}`);
      }
    }
    
    if (!uploadedSuccessfully) {
        res.send("Finished running. Could not complete a successful upload after 3 attempts.");
    }
    
  } catch (error) {
    console.error("Pipeline Error:", error);
    res.status(500).send("Error uploading.");
  }
});

app.listen(PORT, () => console.log(`Server is running at http://localhost:${PORT}`));
