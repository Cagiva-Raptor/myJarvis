/**
 * myJarvis WhatsApp Baileys Bridge
 *
 * JSON-line protocol on stdio:
 *
 * Input commands (stdin):
 *   {"type":"send","jid":"<jid>","text":"<message>"}
 *   {"type":"disconnect"}
 *
 * Output events (stdout):
 *   {"type":"message","jid":"<jid>","sender":"<sender>","text":"<text>","message_id":"<id>"}
 *   {"type":"status","status":"connected"|"disconnected","me":"<jid>"}
 *   {"type":"qr","data":"<qr-string>"}
 *   {"type":"error","message":"<description>"}
 *
 * Message history: every message (live and from the initial history sync) is
 * appended to the JSONL file passed with --messages-file, so the Python side
 * can index chats without keeping this process alive.
 */

import makeWASocket, {
  Browsers,
  type Chat,
  DisconnectReason,
  fetchLatestBaileysVersion,
  type WAMessage,
  useMultiFileAuthState,
  WASocket,
} from "@whiskeysockets/baileys";
import * as fs from "fs";
import * as path from "path";
import * as readline from "readline";
import * as qrcodeTerminal from "qrcode-terminal";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function emit(event: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(event) + "\n");
}

function parseArgs(): { authDir: string; messagesFile: string } {
  const args = process.argv.slice(2);
  let authDir = "./auth";
  let messagesFile = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--auth-dir" && i + 1 < args.length) {
      authDir = args[i + 1];
      i++;
    } else if (args[i] === "--messages-file" && i + 1 < args.length) {
      messagesFile = args[i + 1];
      i++;
    }
  }
  return { authDir, messagesFile };
}

/** Extract the readable text of a WhatsApp message, if any. */
function messageText(msg: WAMessage): string {
  const m = msg.message;
  if (!m) return "";
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ""
  );
}

/** Unix seconds for a WhatsApp message timestamp. */
function messageTimestamp(msg: WAMessage): number {
  const ts = msg.messageTimestamp;
  if (ts === null || ts === undefined) return Math.floor(Date.now() / 1000);
  if (typeof ts === "number") return ts;
  if (typeof ts === "string") return parseInt(ts, 10) || Math.floor(Date.now() / 1000);
  // Long / protobuf int64
  const asNumber = Number((ts as any).toString());
  return Number.isFinite(asNumber) ? asNumber : Math.floor(Date.now() / 1000);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const { authDir, messagesFile } = parseArgs();

  let stream: fs.WriteStream | null = null;
  if (messagesFile) {
    fs.mkdirSync(path.dirname(messagesFile), { recursive: true });
    stream = fs.createWriteStream(messagesFile, { flags: "a" });
  }

  const seen = new Set<string>();

  function record(
    msg: WAMessage,
    chatNames: Map<string, string>,
    emitLive: boolean,
  ): void {
    const jid = msg.key?.remoteJid || "";
    if (!jid || jid === "status@broadcast") return;
    const text = messageText(msg);
    if (!text) return;

    const messageId = msg.key?.id || "";
    if (messageId && seen.has(messageId)) return;
    if (messageId) seen.add(messageId);

    const fromMe = !!msg.key?.fromMe;
    const sender = fromMe ? "me" : msg.key?.participant || jid;
    const chatName = chatNames.get(jid) || "";

    if (stream) {
      stream.write(
        JSON.stringify({
          jid,
          chat_name: chatName,
          sender,
          from_me: fromMe,
          text,
          message_id: messageId,
          timestamp: messageTimestamp(msg),
        }) + "\n",
      );
    }

    if (emitLive) {
      emit({
        type: "message",
        jid,
        sender,
        text,
        message_id: messageId,
      });
    }
  }

  const { state, saveCreds } = await useMultiFileAuthState(authDir);

  // WhatsApp rejects stale protocol versions during the noise handshake, so
  // ask the library for the version WhatsApp Web is currently serving.
  let version: [number, number, number] | undefined;
  try {
    const latest = await fetchLatestBaileysVersion();
    version = latest.version as [number, number, number];
  } catch (err: any) {
    process.stderr.write(`version lookup failed: ${err?.message}\n`);
  }

  let sock: WASocket | null = null;
  const chatNames = new Map<string, string>();
  let stopping = false;

  function startSocket(): void {
    sock = makeWASocket({
      auth: state,
      version,
      // A "Desktop" browser tuple advertises webSubPlatform DARWIN/WIN32 and
      // WhatsApp closes the socket with 428 before any QR is emitted
      // (WhiskeySockets/Baileys#2677).  A plain web-browser tuple connects
      // like web.whatsapp.com does.
      browser: Browsers.ubuntu("Chrome"),
      syncFullHistory: true,
      printQRInTerminal: false,
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        // Show QR in stderr for local debugging and emit structured event.
        qrcodeTerminal.generate(qr, { small: true }, (code: string) => {
          process.stderr.write(code + "\n");
        });
        emit({ type: "qr", data: qr });
      }

      if (connection === "close") {
        const statusCode =
          (lastDisconnect?.error as any)?.output?.statusCode ??
          (DisconnectReason as any).unknown ??
          500;

        if (statusCode === DisconnectReason.loggedOut) {
          emit({ type: "status", status: "disconnected" });
          emit({ type: "error", message: "Logged out from WhatsApp" });
        } else if (!stopping) {
          // Attempt reconnect for transient failures.
          emit({ type: "status", status: "disconnected" });
          startSocket();
        } else {
          emit({ type: "status", status: "disconnected" });
        }
      } else if (connection === "open") {
        emit({ type: "status", status: "connected", me: sock?.user?.id || "" });
      }
    });

    sock.ev.on("messaging-history.set", (batch) => {
      for (const chat of (batch.chats || []) as Chat[]) {
        if (chat.id) chatNames.set(chat.id, chat.name || "");
      }
      for (const msg of batch.messages || []) {
        record(msg, chatNames, false);
      }
    });

    sock.ev.on("chats.upsert", (chats) => {
      for (const chat of chats as Chat[]) {
        if (chat.id) chatNames.set(chat.id, chat.name || chatNames.get(chat.id) || "");
      }
    });

    sock.ev.on("messages.upsert", (m) => {
      for (const msg of m.messages) {
        if (msg.key?.remoteJid === "status@broadcast") continue;
        record(msg, chatNames, true);
      }
    });
  }

  startSocket();

  // -----------------------------------------------------------------------
  // Stdin command processing
  // -----------------------------------------------------------------------

  const rl = readline.createInterface({ input: process.stdin });

  rl.on("line", async (line: string) => {
    let cmd: Record<string, unknown>;
    try {
      cmd = JSON.parse(line);
    } catch {
      emit({ type: "error", message: "Invalid JSON on stdin" });
      return;
    }

    if (cmd.type === "send" && sock) {
      try {
        await sock.sendMessage(cmd.jid as string, { text: cmd.text as string });
      } catch (err: any) {
        emit({ type: "error", message: `Send failed: ${err.message}` });
      }
    } else if (cmd.type === "disconnect") {
      stopping = true;
      if (sock) {
        sock.end(undefined);
      }
      if (stream) stream.end();
      emit({ type: "status", status: "disconnected" });
      process.exit(0);
    }
  });

  rl.on("close", () => {
    stopping = true;
    if (sock) {
      sock.end(undefined);
    }
    if (stream) stream.end();
    process.exit(0);
  });
}

main().catch((err) => {
  emit({ type: "error", message: `Fatal: ${err.message}` });
  process.exit(1);
});
