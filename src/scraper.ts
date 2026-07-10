import { promises as fs } from "node:fs";
import path from "node:path";
import { stdin as input, stdout as output } from "node:process";
import * as readline from "node:readline/promises";
import dotenv from "dotenv";
import { TelegramClient, sessions } from "telegram";

const { StringSession } = sessions;

dotenv.config();

type ScrapeOptions = {
  channels: string[];
  limit: number;
  outputDir: string;
};

function splitCsv(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseArgs(argv: string[]): ScrapeOptions {
  const channelValues: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];

    if (arg === "--channel" || arg === "--channels") {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        channelValues.push(...splitCsv(next));
        i += 1;
      }
      continue;
    }

    if (arg.startsWith("--channel=")) {
      channelValues.push(...splitCsv(arg.slice("--channel=".length)));
      continue;
    }

    if (arg.startsWith("--channels=")) {
      channelValues.push(...splitCsv(arg.slice("--channels=".length)));
    }
  }

  const envChannels = splitCsv(process.env.TARGET_CHANNELS ?? process.env.TARGET_CHANNEL);

  return {
    channels: channelValues.length > 0 ? channelValues : envChannels,
    limit: Number(process.env.MAX_MESSAGES ?? 20),
    outputDir: process.env.OUTPUT_DIR ?? "./downloads"
  };
}

function normalizeChannelName(channel: string): string {
  return channel.replace(/^[@+]/, "").replace(/[^a-zA-Z0-9._-]+/g, "_");
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function askQuestion(question: string): Promise<string> {
  const rl = readline.createInterface({ input, output });
  const answer = await rl.question(question);
  rl.close();
  return answer;
}

async function createClient(sessionFilePath: string): Promise<TelegramClient> {
  const apiId = Number(process.env.TG_API_ID ?? 0);
  const apiHash = process.env.TG_API_HASH ?? "";

  if (!apiId || !apiHash) {
    throw new Error("Set TG_API_ID and TG_API_HASH in your environment or .env file.");
  }

  let session = "";
  try {
    session = await fs.readFile(sessionFilePath, "utf-8");
  } catch {
    session = "";
  }

  const client = new TelegramClient(new StringSession(session), apiId, apiHash, {
    connectionRetries: 5
  });

  await client.start({
    phoneNumber: async () => process.env.TG_PHONE_NUMBER ?? (await askQuestion("Enter your phone number (+countrycode): ")),
    phoneCode: async () => (await askQuestion("Enter the Telegram code: ")),
    onError: (error: unknown) => console.error("Telegram auth error:", error)
  });

  const sessionStore = client.session as unknown as { save?: () => string | void };
  const sessionString = typeof sessionStore.save === "function" ? sessionStore.save() ?? "" : "";
  await fs.writeFile(sessionFilePath, sessionString);
  return client;
}

async function scrapeVideos(client: TelegramClient, channel: string, options: ScrapeOptions): Promise<void> {
  if (!channel) {
    throw new Error("Please provide a channel with --channel, --channels, or TARGET_CHANNELS.");
  }

  const safeChannelName = normalizeChannelName(channel);
  const channelOutputDir = path.join(options.outputDir, safeChannelName);
  await fs.mkdir(channelOutputDir, { recursive: true });

  const entity = await client.getEntity(channel);
  const messages = await client.getMessages(entity, {
    limit: Math.max(options.limit, 50),
    reverse: true
  });
  let downloadedCount = 0;
  let foundMediaCount = 0;
  const manifest: Array<Record<string, unknown>> = [];

  for (const [index, message] of messages.entries()) {
    const msg = message as any;
    const mediaDocument = msg.document ?? msg.media?.document;
    const mediaType = msg.media?.className || msg.media?._ || msg.media?.constructor?.name;

    if (index < 20) {
      console.log(`[message ${msg.id}]`, JSON.stringify({
        id: msg.id,
        text: msg.message,
        hasMedia: Boolean(msg.media),
        mediaType,
        hasDocument: Boolean(msg.document),
        documentType: mediaDocument?.className || mediaDocument?._,
        mimeType: mediaDocument?.mimeType,
        attributes: Array.isArray(mediaDocument?.attributes)
          ? mediaDocument.attributes.map((attr: any) => attr?.className || attr?._)
          : [],
        hasVideoField: Boolean(msg.video)
      }, null, 2));
    }

    if (!mediaDocument) {
      continue;
    }

    foundMediaCount += 1;

    const isVideo =
      Boolean(mediaDocument.mimeType?.startsWith("video/")) ||
      Boolean(
        Array.isArray(mediaDocument.attributes) &&
          mediaDocument.attributes.some(
            (attr: any) => attr?.className === "DocumentAttributeVideo" || attr?._ === "DocumentAttributeVideo"
          )
      );

    if (!isVideo) {
      continue;
    }

    const fileName = mediaDocument.fileName ?? msg.file?.name ?? `${msg.id}.mp4`;
    const outputPath = path.join(channelOutputDir, fileName);
    const metadataPath = `${outputPath}.json`;

    if (await fileExists(outputPath) || await fileExists(metadataPath)) {
      console.log(`Skipping existing file: ${outputPath}`);
      continue;
    }

    try {
      await client.downloadMedia(msg, { outputFile: outputPath });

      const messageText = typeof msg.message === "string" ? msg.message.trim() : "";
      const title = messageText.split(/\r?\n/).find(Boolean) || `telegram-video-${msg.id}`;
      const metadata = {
        messageId: msg.id,
        channel,
        title,
        description: messageText || "",
        videoFileName: fileName,
        videoPath: outputPath,
        mimeType: mediaDocument.mimeType ?? null,
        mediaType,
        timestamp: msg.date ? new Date(msg.date * 1000).toISOString() : null,
        downloadedAt: new Date().toISOString()
      };

      await fs.writeFile(metadataPath, JSON.stringify(metadata, null, 2));
      manifest.push(metadata);
      downloadedCount += 1;
      console.log(`Downloaded: ${outputPath}`);
      console.log(`Saved metadata: ${metadataPath}`);
    } catch (error) {
      console.error(`Failed to download message ${msg.id}:`, error);
    }
  }

  await fs.writeFile(path.join(options.outputDir, `${safeChannelName}-manifest.json`), JSON.stringify(manifest, null, 2));
  console.log(`Scanned ${messages.length} messages for ${channel}; found ${foundMediaCount} media message(s).`);
  console.log(`Finished. Downloaded ${downloadedCount} video(s) from ${channel}.`);
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const sessionFilePath = path.resolve(process.cwd(), ".telegram-session");

  if (!options.channels.length) {
    throw new Error("Please provide at least one channel with --channel/--channels or TARGET_CHANNELS.");
  }

  console.log(`Connecting to Telegram and scraping videos from ${options.channels.join(", ")}...`);
  const client = await createClient(sessionFilePath);

  for (const channel of options.channels) {
    await scrapeVideos(client, channel, options);
  }

  await client.disconnect();
}

main().catch((error) => {
  console.error("Scraper failed:", error);
  process.exitCode = 1;
});
