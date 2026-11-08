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
// 1. CREDENTIALS
// ==========================================
const apiId = Number(process.env.TELEGRAM_API_ID);
const apiHash = process.env.TELEGRAM_API_HASH;
const stringSession = new StringSession(process.env.TELEGRAM_STRING_SESSION);

const oauth2Client = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  "https://developers.google.com/oauthplayground"
);
oauth2Client.setCredentials({ refresh_token: process.env.GOOGLE_REFRESH_TOKEN });

const drive = google.drive({ version: "v3", auth: oauth2Client });
const youtube = google.youtube({ version: "v3", auth: oauth2Client });

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// ==========================================
// 2. HELPER FUNCTIONS
// ==========================================
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function generateYouTubeMetadata(rawCaption) {
  try {
    const prompt = `Write a highly engaging YouTube Shorts title and description based on this raw video caption: "${rawCaption}". Rules: 1. Title under 80 chars with emojis. 2. Description 2-3 sentences + 5 hashtags. 3. No "Wealth" word. Format: TITLE: [Your Title] \n DESCRIPTION: [Your Description]`;
    const model = genAI.getGenerativeModel({ model: "gemini-flash-latest" });
    const result = await model.generateContent(prompt);
    const text = result.response.text();
    
    const titleMatch = text.match(/TITLE:\s*(.*)/);
    const descMatch = text.match(/DESCRIPTION:\s*([\s\S]*)/);

    return {
      title: titleMatch ? titleMatch[1].trim().substring(0, 100) : "Must Watch! 🔥",
      description: descMatch ? descMatch[1].trim() : "#shorts #viral",
    };
  } catch (error) {
    console.error("Gemini API Error:", error.message);
    return { title: rawCaption.substring(0, 80) || "Amazing Video 🔥", description: "#shorts #trending" };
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
        if (status.uploadStatus === "rejected" || status.uploadStatus === "failed") return { safe: false, reason: status.rejectionReason };
        if (status.uploadStatus === "processed") return { safe: true };
      }
    } catch (error) {}
    attempts++;
  }
  return { safe: true }; 
}

// Meta (IG & FB) Upload Pipeline
async function uploadToMeta(fileId, metadata) {
  // Use Render's default environment URL variable, or fallback
  const baseUrl = process.env.RENDER_EXTERNAL_URL || "https://video-6zeq.onrender.com";
  const videoUrl = `${baseUrl}/stream/${fileId}`;
  
  const token = process.env.META_ACCESS_TOKEN;
  const igId = process.env.IG_ACCOUNT_ID;
  const fbId = process.env.FB_PAGE_ID;
  const caption = `${metadata.title}\n\n${metadata.description}`;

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
        await sleep(10000); // Polling required by IG API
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
    } else {
        console.log("❌ IG upload init failed:", igInit);
    }
  } catch (error) { console.error("IG Error:", error.message); }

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
    } else {
        console.log("❌ FB upload init failed:", fbInit);
    }
  } catch (error) { console.error("FB Error:", error.message); }
}

// ==========================================
// 3. TELEGRAM CLIENT SETUP
// ==========================================
let currentJob = { progress: 0, status: "Idle" };

const client = new TelegramClient(stringSession, apiId, apiHash, {
  connectionRetries: 10, requestRetries: 10, timeout: 60000, useWSS: true,
});

client.addEventHandler(async (event) => {
  const message = event.message;
  if (message.media) {
    let fileName = `${new Date().toLocaleDateString("en-IN").replace(/\//g, "-")}.mp4`;
    let rawCaption = message.message || "";
    if (rawCaption) {
      let text = rawCaption.replace(/^.*?[-—–]/s, "").replace(/Wealth/gi, "").trim().split(/\s{2,}/)[0];
      const sanitized = text.replace(/[\\/:*?"<>|]/g, "").replace(/\n/g, " ").substring(0, 240).trim();
      if (sanitized) fileName = `${sanitized}.mp4`;
    }

    try {
      const buffer = await client.downloadMedia(message);
      if (buffer) {
        const bufferStream = new stream.PassThrough();
        bufferStream.end(buffer);
        await drive.files.create({
          requestBody: { name: fileName, parents: [process.env.GOOGLE_DRIVE_FOLDER_ID] },
          media: { mimeType: "video/mp4", body: bufferStream },
          fields: "id",
        });
        console.log("✅ Uploaded to Google Drive!");
      }
    } catch (error) { console.error("Telegram Download Error:", error); }
  }
}, new NewMessage({ chats: ["iggram_bot"] }));

// ==========================================
// 4. EXPRESS ROUTES
// ==========================================
app.get("/", (req, res) => res.sendFile(__dirname + "/index.html"));
app.get("/upload-status", (req, res) => res.json(currentJob));
app.post("/send-telegram", async (req, res) => {
  if (!client.connected) await client.connect();
  await client.sendMessage("iggram_bot", { message: req.body.link });
  res.send("✅ Sent to bot!");
});

app.get("/queue-count", async (req, res) => {
  try {
    const driveRes = await drive.files.list({
      q: `'${process.env.GOOGLE_DRIVE_FOLDER_ID}' in parents and mimeType='video/mp4' and trashed=false`,
      fields: "files(id)", 
    });
    res.json({ count: driveRes.data.files ? driveRes.data.files.length : 0 });
  } catch (error) { res.status(500).json({ count: 0 }); }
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

app.get("/upload-youtube", async (req, res) => {
  try {
    let uploadedSuccessfully = false;
    let videosTried = 0;
    
    while (!uploadedSuccessfully && videosTried < 3) {
      const driveRes = await drive.files.list({
        q: `'${process.env.GOOGLE_DRIVE_FOLDER_ID}' in parents and mimeType='video/mp4' and trashed=false`,
        fields: "files(id, name, parents)", orderBy: "createdTime asc", pageSize: 1,
      });

      const files = driveRes.data.files;
      if (!files || files.length === 0) return res.send("No videos left in queue.");

      const video = files[0];
      videosTried++;

      const rawCaption = video.name.replace(".mp4", "");
      const ytMetadata = await generateYouTubeMetadata(rawCaption);
      
      const fileStream = await drive.files.get({ fileId: video.id, alt: "media" }, { responseType: "stream" });

      const now = new Date();
      const formatter = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" });
      let [year, month, day] = formatter.format(now).split("-");
      let targetDate = new Date(`${year}-${month}-${day}T07:00:00+05:30`);
      if (targetDate < now) targetDate = new Date(now.getTime() + 30 * 60 * 1000);

      const ytResponse = await youtube.videos.insert({
        part: "snippet,status",
        requestBody: {
          snippet: { title: ytMetadata.title, description: ytMetadata.description, categoryId: "22" },
          status: { privacyStatus: "private", publishAt: targetDate.toISOString(), selfDeclaredMadeForKids: false },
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
      } else {
        console.log("✅ Passed YouTube checks! Now pushing to Meta...");
        
        // PUSH TO IG & FB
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
    res.send("Finished running. Could not complete a successful upload.");
  } catch (error) {
    console.error("Pipeline Error:", error);
    res.status(500).send("Error uploading.");
  }
});

app.listen(PORT, () => console.log(`Server is running at http://localhost:${PORT}`));
