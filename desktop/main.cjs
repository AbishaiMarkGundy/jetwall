// jetwall desktop: runs the same Next.js server the Docker image runs, bound to
// 127.0.0.1 on a free port, inside Electron's own Node (no Node install needed),
// and shows it in a window. Single user, on your own machine.
//
// GitHub: if the GitHub CLI is installed and signed in (`gh auth login`), its
// token is handed to the local server, so your real repos show up. Otherwise
// jetwall opens in Demo Mode. Extra settings (Slack etc.) go in jetwall.env in
// the app's data folder: Jetwall menu → Open settings file.
"use strict";

const { app, BrowserWindow, Menu, dialog, shell, utilityProcess } = require("electron");
const { execFile } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");

const isMac = process.platform === "darwin";
const isWin = process.platform === "win32";

let server = null;
let baseUrl = null;
let mainWindow = null;
let quitting = false;

const userData = () => app.getPath("userData");
const envFile = () => path.join(userData(), "jetwall.env");
const logFile = () => path.join(userData(), "server.log");

const ENV_TEMPLATE = `# jetwall desktop settings. Restart jetwall after editing (Jetwall → Restart server).
# Lines are KEY=value; # starts a comment. See .env.example in the jetwall repo
# for every option.

# GitHub: leave empty to use your GitHub CLI login (\`gh auth login\`).
# GITHUB_TOKEN=

# Slack nudges and digests (optional; teams can also connect their own Slack app in Settings → Teams)
# SLACK_BOT_TOKEN=
# SLACK_WEBHOOK_URL=
`;

/** Where the standalone Next.js server lives: packaged, or a local build. */
function serverDir() {
  return app.isPackaged ? path.join(process.resourcesPath, "server") : path.join(__dirname, "..", ".next", "standalone");
}

function readEnvFile() {
  const out = {};
  if (!fs.existsSync(envFile())) {
    fs.mkdirSync(userData(), { recursive: true });
    fs.writeFileSync(envFile(), ENV_TEMPLATE);
    return out;
  }
  for (const line of fs.readFileSync(envFile(), "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let value = m[2];
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    if (value) out[m[1]] = value;
  }
  return out;
}

/** A stable per-install secret for session cookies, kept in the data folder. */
function sessionSecret() {
  const file = path.join(userData(), "secret");
  try {
    const existing = fs.readFileSync(file, "utf8").trim();
    if (existing) return existing;
  } catch {}
  const secret = crypto.randomBytes(32).toString("base64");
  fs.mkdirSync(userData(), { recursive: true });
  fs.writeFileSync(file, secret, { mode: 0o600 });
  return secret;
}

/** Apps opened from Finder/Explorer don't get your shell's PATH; add the usual gh locations. */
function ghPath() {
  const extra = isWin
    ? [path.join(process.env.ProgramFiles || "C:\\Program Files", "GitHub CLI"), path.join(process.env.LOCALAPPDATA || "", "Programs", "GitHub CLI")]
    : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/home/linuxbrew/.linuxbrew/bin", path.join(process.env.HOME || "", ".local", "bin")];
  return [...extra, process.env.PATH || ""].join(path.delimiter);
}

/** The signed-in GitHub CLI's token, or null if gh isn't installed or signed in. */
function ghToken() {
  return new Promise((resolve) => {
    execFile("gh", ["auth", "token"], { env: { ...process.env, PATH: ghPath() }, timeout: 5000, windowsHide: true }, (err, stdout) => {
      const token = String(stdout || "").trim();
      resolve(!err && token ? token : null);
    });
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function waitForServer(url, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const req = http.get(`${url}/api/healthz`, (res) => {
        res.resume();
        if (res.statusCode === 200) resolve();
        else retry();
      });
      req.on("error", retry);
      req.setTimeout(2000, () => req.destroy());
    };
    const retry = () => (Date.now() > deadline ? reject(new Error("jetwall's server didn't start in time.")) : setTimeout(attempt, 200));
    attempt();
  });
}

async function startServer() {
  const dir = serverDir();
  const entry = path.join(dir, "server.js");
  if (!fs.existsSync(entry)) throw new Error(`Server bundle not found at ${entry}. Run "npm run desktop:prepare" first.`);

  const port = await freePort();
  const fileEnv = readEnvFile();
  const token = fileEnv.GITHUB_TOKEN || (await ghToken());
  const secret = sessionSecret();
  const dataDir = path.join(userData(), "data");
  fs.mkdirSync(dataDir, { recursive: true });

  const env = {
    ...process.env,
    ...fileEnv,
    NODE_ENV: "production",
    NEXT_TELEMETRY_DISABLED: "1",
    PORT: String(port),
    HOSTNAME: "127.0.0.1",
    JETWALL_AUTH_SECRET: secret,
    AUTH_SECRET: secret,
    AUTH_TRUST_HOST: "true",
    JETWALL_DATA_DIR: dataDir,
    JETWALL_TEAM_STORE: fileEnv.JETWALL_TEAM_STORE || "file",
    JETWALL_APP_URL: `http://127.0.0.1:${port}`,
  };
  if (token) env.GITHUB_TOKEN = token;
  else delete env.GITHUB_TOKEN;

  const log = fs.createWriteStream(logFile(), { flags: "w" });
  log.write(`jetwall ${app.getVersion()} on ${process.platform}-${process.arch}, port ${port}, GitHub: ${token ? (fileEnv.GITHUB_TOKEN ? "jetwall.env" : "gh CLI") : "none (Demo Mode)"}\n`);

  server = utilityProcess.fork(entry, [], { cwd: dir, env, stdio: "pipe", serviceName: "jetwall server" });
  server.stdout?.pipe(log);
  server.stderr?.pipe(log);
  server.on("exit", (code) => {
    server = null;
    if (!quitting) {
      dialog.showErrorBox("jetwall stopped", `The local server exited (code ${code}). Details are in:\n${logFile()}`);
      app.quit();
    }
  });

  baseUrl = `http://127.0.0.1:${port}`;
  await waitForServer(baseUrl);
}

function stopServer() {
  if (server) {
    server.removeAllListeners("exit");
    server.kill();
    server = null;
  }
}

const isLocal = (url) => {
  try {
    return new URL(url).origin === baseUrl;
  } catch {
    return false;
  }
};

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 420,
    minHeight: 500,
    backgroundColor: "#0d1117",
    title: "jetwall",
    show: false,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  mainWindow.once("ready-to-show", () => mainWindow.show());
  // Anything that isn't jetwall itself (GitHub PRs, Slack) opens in your browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (!isLocal(url) && /^https?:/.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!isLocal(url)) {
      event.preventDefault();
      if (/^https?:/.test(url)) void shell.openExternal(url);
    }
  });
  mainWindow.on("closed", () => (mainWindow = null));
  void mainWindow.loadURL(`${baseUrl}/inbox`);
}

async function restartServer() {
  stopServer();
  await startServer();
  if (mainWindow) await mainWindow.loadURL(`${baseUrl}/inbox`);
  else createWindow();
}

function buildMenu() {
  const jetwallItems = [
    { label: "Open in Browser", accelerator: "CmdOrCtrl+Shift+O", click: () => baseUrl && shell.openExternal(`${baseUrl}/inbox`) },
    { label: "Open Settings File…", click: () => { readEnvFile(); void shell.openPath(envFile()); } },
    { label: "Restart Server (reloads gh login and settings)", click: () => restartServer().catch((e) => dialog.showErrorBox("jetwall", String(e?.message || e))) },
    { label: "Show Server Log", click: () => shell.showItemInFolder(logFile()) },
    { type: "separator" },
    { label: "jetwall on GitHub", click: () => shell.openExternal("https://github.com/AbishaiMarkGundy/jetwall") },
  ];
  const template = [
    ...(isMac ? [{ role: "appMenu" }] : []),
    { label: "Jetwall", submenu: jetwallItems },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
  ];
  if (!isMac) template.unshift({ role: "fileMenu" });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    buildMenu();
    try {
      await startServer();
    } catch (e) {
      dialog.showErrorBox("jetwall couldn't start", `${e?.message || e}\n\nDetails: ${logFile()}`);
      app.quit();
      return;
    }
    createWindow();
    app.on("activate", () => {
      if (!mainWindow && baseUrl) createWindow();
    });
  });

  app.on("window-all-closed", () => {
    if (!isMac) app.quit();
  });
  app.on("before-quit", () => {
    quitting = true;
    stopServer();
  });
}
