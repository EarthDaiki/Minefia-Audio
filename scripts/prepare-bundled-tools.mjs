import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const toolsRoot = path.join(projectRoot, "src-tauri", "bundled-tools");
const target = process.env.TAURI_ENV_TARGET_TRIPLE ?? process.env.RUST_TARGET ?? "";
const platform = target.includes("apple-darwin")
  ? "darwin"
  : target.includes("windows")
    ? "win32"
    : target.includes("linux")
      ? "linux"
      : process.platform;
const architecture = target.startsWith("aarch64-") || target.startsWith("arm64-")
  ? "arm64"
  : target.startsWith("x86_64-")
    ? "x64"
    : process.arch === "arm64"
      ? "arm64"
      : "x64";
const ytdlpVersion = "2026.10.21";
const toolSetVersion = platform === "darwin"
  ? `ffmpeg-macos-9.0.1-network-lgpl-mozilla-ca-ytdlp-${ytdlpVersion}`
  : `ffmpeg-${platform}-btbn-lgpl-shared-v1-mozilla-ca-ytdlp-${ytdlpVersion}`;
const ytdlpRelease = `https://github.com/yt-dlp/yt-dlp/releases/download/${ytdlpVersion}`;
const ytdlpAsset = platform === "darwin"
  ? "yt-dlp_macos"
  : platform === "linux"
    ? architecture === "arm64" ? "yt-dlp_linux_aarch64" : "yt-dlp_linux"
    : architecture === "arm64" ? "yt-dlp_arm64.exe" : "yt-dlp.exe";
const executableSuffix = platform === "win32" ? ".exe" : "";

function log(message) {
  process.stdout.write(`[bundled-tools] ${message}\n`);
}

async function download(url) {
  const response = await fetch(url, { headers: { "User-Agent": "Minefia-Audio-build" } });
  if (!response.ok) throw new Error(`Download failed (${response.status}): ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

function prepareDirectory() {
  mkdirSync(toolsRoot, { recursive: true });
  const targetMarker = path.join(toolsRoot, ".target-version");
  const expectedMarker = `${platform}/${architecture}/${toolSetVersion}`;
  const ytDlpPath = path.join(toolsRoot, "yt-dlp", `yt-dlp${executableSuffix}`);
  const ffmpegPath = path.join(toolsRoot, "ffmpeg", "bin", `ffmpeg${executableSuffix}`);
  const ffprobePath = path.join(toolsRoot, "ffmpeg", "bin", `ffprobe${executableSuffix}`);
  const caBundlePath = path.join(toolsRoot, "ffmpeg", "certificates", "cacert.pem");
  if (process.env.MINEFIA_FORCE_TOOL_REFRESH !== "1"
      && existsSync(ytDlpPath) && existsSync(ffmpegPath) && existsSync(ffprobePath)
      && existsSync(caBundlePath)
      && existsSync(targetMarker) && readFileSync(targetMarker, "utf8") === expectedMarker) {
    log(`Reusing staged tools for ${platform}/${architecture}. Set MINEFIA_FORCE_TOOL_REFRESH=1 to redownload.`);
    return true;
  }
  for (const entry of readdirSync(toolsRoot)) {
    if (entry !== ".gitkeep") rmSync(path.join(toolsRoot, entry), { recursive: true, force: true });
  }
  mkdirSync(path.join(toolsRoot, "ffmpeg", "bin"), { recursive: true });
  mkdirSync(path.join(toolsRoot, "yt-dlp"), { recursive: true });
  return false;
}

function ensureMacFfmpeg() {
  const targetTriple = architecture === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
  const result = spawnSync("bash", [
    path.join(projectRoot, "scripts", "build-network-ffmpeg-macos.sh"),
    targetTriple,
  ], { stdio: "inherit" });
  if (result.status !== 0) throw new Error(`Could not build network-enabled LGPL FFmpeg for ${targetTriple}.`);

  const outputDir = path.join(projectRoot, "src-tauri", "target", "ffmpeg-network", targetTriple, "output");
  cpSync(path.join(outputDir, "bin"), path.join(toolsRoot, "ffmpeg", "bin"), { recursive: true });
  cpSync(path.join(outputDir, "LICENSES"), path.join(toolsRoot, "ffmpeg", "LICENSES"), { recursive: true });
  cpSync(path.join(outputDir, "BUILDINFO.txt"), path.join(toolsRoot, "ffmpeg", "BUILDINFO.txt"));
  for (const name of ["ffmpeg", "ffprobe"]) {
    const chmod = spawnSync("chmod", ["755", path.join(toolsRoot, "ffmpeg", "bin", name)]);
    if (chmod.status !== 0) throw new Error(`Could not mark bundled ${name} executable.`);
  }
  log(`Prepared network-enabled LGPL FFmpeg 9.0.1 (${architecture}).`);
}

async function ensureWindowsFfmpeg() {
  const packageInfo = await downloadLatestBtbNArchive("win", architecture);

  const tempDir = mkdtempSync(path.join(os.tmpdir(), "minefia-ffmpeg-"));
  try {
    const archivePath = path.join(tempDir, packageInfo.asset);
    writeFileSync(archivePath, packageInfo.archive);
    const extracted = spawnSync("tar", ["-xf", archivePath, "-C", tempDir], { stdio: "inherit" });
    if (extracted.status !== 0) throw new Error("Could not unpack the LGPL FFmpeg archive (tar failed).");
    const binDir = findDirectoryWith(tempDir, "ffmpeg.exe");
    if (!binDir || !existsSync(path.join(binDir, "ffprobe.exe"))) {
      throw new Error("The downloaded archive did not contain ffmpeg.exe and ffprobe.exe.");
    }
    cpSync(binDir, path.join(toolsRoot, "ffmpeg", "bin"), { recursive: true });
    copyLicenseFiles(path.dirname(binDir), path.join(toolsRoot, "ffmpeg", "LICENSES", "upstream"));
    const licenseDir = path.join(toolsRoot, "ffmpeg", "LICENSES", "ffmpeg");
    mkdirSync(licenseDir, { recursive: true });
    writeFileSync(
      path.join(licenseDir, "COPYING.LGPLv2.1"),
      await download("https://raw.githubusercontent.com/FFmpeg/FFmpeg/n9.0/COPYING.LGPLv2.1"),
    );
    writeFileSync(
      path.join(path.dirname(licenseDir), "NOTICE.txt"),
      `FFmpeg LGPL shared build from BtbN/FFmpeg-Builds (${packageInfo.releaseTag}).\nSee BUILDINFO.txt for the exact release asset and source references.\n`,
    );
    writeFileSync(
      path.join(toolsRoot, "ffmpeg", "BUILDINFO.txt"),
      `FFmpeg LGPL shared build\nRelease: ${packageInfo.releaseTag}\nAsset: ${packageInfo.asset}\nSHA-256: ${packageInfo.actualDigest}\nSource/build project: https://github.com/BtbN/FFmpeg-Builds/tree/${packageInfo.releaseTag}\nFFmpeg source: https://github.com/FFmpeg/FFmpeg\n\nThis is an LGPL shared build. The archive's adjacent DLLs are bundled with ffmpeg.exe and ffprobe.exe.\n`,
    );
    log(`Prepared checksum-verified LGPL FFmpeg (${architecture}).`);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
  verifyNetworkCapabilities(path.join(toolsRoot, "ffmpeg", "bin", "ffprobe.exe"));
}

async function ensureLinuxFfmpeg() {
  const packageInfo = await downloadLatestBtbNArchive("linux", architecture);

  const tempDir = mkdtempSync(path.join(os.tmpdir(), "minefia-ffmpeg-"));
  try {
    const archivePath = path.join(tempDir, packageInfo.asset);
    writeFileSync(archivePath, packageInfo.archive);
    const extracted = spawnSync("tar", ["-xf", archivePath, "-C", tempDir], { stdio: "inherit" });
    if (extracted.status !== 0) throw new Error("Could not unpack the LGPL FFmpeg archive (tar failed).");
    const binDir = findDirectoryWith(tempDir, "ffmpeg");
    if (!binDir || !existsSync(path.join(binDir, "ffprobe"))) {
      throw new Error("The downloaded archive did not contain ffmpeg and ffprobe binaries.");
    }
    cpSync(binDir, path.join(toolsRoot, "ffmpeg", "bin"), { recursive: true });

    const archiveRoot = path.dirname(binDir);
    const libDir = path.join(archiveRoot, "lib");
    if (!existsSync(libDir) || readdirSync(libDir).length === 0) {
      throw new Error("The Linux shared FFmpeg archive did not contain its required lib directory.");
    }
    cpSync(libDir, path.join(toolsRoot, "ffmpeg", "lib"), { recursive: true, dereference: true });
    copyLicenseFiles(archiveRoot, path.join(toolsRoot, "ffmpeg", "LICENSES", "upstream"));
    const licenseDir = path.join(toolsRoot, "ffmpeg", "LICENSES", "ffmpeg");
    mkdirSync(licenseDir, { recursive: true });
    writeFileSync(
      path.join(licenseDir, "COPYING.LGPLv2.1"),
      await download("https://raw.githubusercontent.com/FFmpeg/FFmpeg/n9.0/COPYING.LGPLv2.1"),
    );
    writeFileSync(
      path.join(toolsRoot, "ffmpeg", "BUILDINFO.txt"),
      `FFmpeg LGPL shared build\nRelease: ${packageInfo.releaseTag}\nAsset: ${packageInfo.asset}\nSHA-256: ${packageInfo.actualDigest}\nSource/build project: https://github.com/BtbN/FFmpeg-Builds/tree/${packageInfo.releaseTag}\nFFmpeg source: https://github.com/FFmpeg/FFmpeg\n\nLinux shared libraries are bundled beside the tools under ../lib. The binary's RUNPATH resolves these libraries relative to its own location.\n`,
    );
    log(`Prepared checksum-verified LGPL FFmpeg (${architecture}, Linux).`);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
  verifyNetworkCapabilities(path.join(toolsRoot, "ffmpeg", "bin", "ffprobe"));
}

async function downloadLatestBtbNArchive(platformName, targetArchitecture) {
  const targetName = platformName === "win"
    ? targetArchitecture === "arm64" ? "winarm64" : "win64"
    : targetArchitecture === "arm64" ? "linuxarm64" : "linux64";
  const extension = platformName === "win" ? "zip" : "tar.xz";
  const escapedExtension = extension.replaceAll(".", "\\.");
  const assetPattern = new RegExp(`^ffmpeg-N-.*-${targetName}-lgpl-shared\\.${escapedExtension}$`);
  const releasesResponse = await fetch("https://api.github.com/repos/BtbN/FFmpeg-Builds/releases?per_page=100", {
    headers: { "User-Agent": "Minefia-Audio-build", Accept: "application/vnd.github+json" },
  });
  if (!releasesResponse.ok) throw new Error(`Could not list BtbN FFmpeg releases (${releasesResponse.status}).`);
  const releases = await releasesResponse.json();
  const release = releases.find((item) => item.assets?.some((asset) => assetPattern.test(asset.name)));
  if (!release) throw new Error(`No BtbN LGPL shared FFmpeg release was found for ${targetName}.`);
  const metadata = release.assets.find((item) => assetPattern.test(item.name));
  if (!metadata?.digest?.startsWith("sha256:")) {
    throw new Error(`BtbN release ${release.tag_name} does not publish a SHA-256 digest for ${metadata?.name ?? targetName}.`);
  }
  const archive = await download(metadata.browser_download_url);
  const actualDigest = createHash("sha256").update(archive).digest("hex");
  if (actualDigest !== metadata.digest.slice("sha256:".length)) {
    throw new Error(`The downloaded ${metadata.name} archive failed its SHA-256 check.`);
  }
  log(`Selected BtbN ${targetName} LGPL shared build ${release.tag_name}: ${metadata.name}.`);
  return { archive, asset: metadata.name, actualDigest, releaseTag: release.tag_name };
}

function verifyNetworkCapabilities(ffprobePath) {
  const isLinuxGlibcHost = platform !== "linux" || Boolean(process.report?.getReport?.().header?.glibcVersionRuntime);
  const isNativeTarget = platform === process.platform
    && architecture === (process.arch === "arm64" ? "arm64" : "x64")
    && isLinuxGlibcHost;
  if (!isNativeTarget) {
    log(`Runtime protocol check skipped: ${platform}/${architecture} binary cannot run on this ${process.platform}/${process.arch} build host.`);
    return;
  }

  const protocolsResult = spawnSync(ffprobePath, ["-protocols"], { encoding: "utf8" });
  if (protocolsResult.error || protocolsResult.status !== 0) {
    throw new Error(`Could not run bundled ffprobe to check network protocols: ${protocolsResult.error?.message ?? protocolsResult.stderr}`);
  }
  const demuxersResult = spawnSync(ffprobePath, ["-demuxers"], { encoding: "utf8" });
  if (demuxersResult.error || demuxersResult.status !== 0) {
    throw new Error(`Could not run bundled ffprobe to check HLS support: ${demuxersResult.error?.message ?? demuxersResult.stderr}`);
  }
  const protocols = protocolsResult.stdout.split(/\r?\n/).map((line) => line.trim());
  for (const required of ["http", "https", "tcp", "tls"]) {
    if (!protocols.includes(required)) throw new Error(`Bundled ffprobe is missing required network protocol: ${required}.`);
  }
  if (!demuxersResult.stdout.split(/\r?\n/).some((line) => /\s+hls\s/.test(line))) {
    throw new Error("Bundled ffprobe is missing the HLS demuxer.");
  }
  log("Verified ffprobe HTTP/HTTPS/TLS protocols and HLS demuxer on the native build host.");
}

function findDirectoryWith(root, filename) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const fullPath = path.join(root, entry.name);
    if (entry.isFile() && entry.name === filename) return root;
    if (entry.isDirectory()) {
      const found = findDirectoryWith(fullPath, filename);
      if (found) return found;
    }
  }
  return null;
}

function copyLicenseFiles(source, destination) {
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const fullPath = path.join(source, entry.name);
    if (entry.isDirectory()) {
      copyLicenseFiles(fullPath, path.join(destination, entry.name));
    } else if (entry.isFile() && /^(LICENSE|COPYING|PATENTS)(\.|$)/i.test(entry.name)) {
      mkdirSync(destination, { recursive: true });
      cpSync(fullPath, path.join(destination, entry.name));
    }
  }
}

async function prepareYtDlp() {
  const sumsResponse = await fetch(`${ytdlpRelease}/SHA2-256SUMS`, { headers: { "User-Agent": "Minefia-Audio-build" } });
  if (!sumsResponse.ok) throw new Error(`Could not retrieve the pinned yt-dlp checksum manifest (${sumsResponse.status}).`);
  const sums = await sumsResponse.text();
  const expected = sums.match(new RegExp(`^([a-f0-9]{64})\\s+\\*?${ytdlpAsset.replaceAll(".", "\\.")}\\s*$`, "m"))?.[1];
  if (!expected) throw new Error(`No SHA-256 entry for ${ytdlpAsset} in the pinned yt-dlp release.`);
  const binary = await download(`${ytdlpRelease}/${ytdlpAsset}`);
  const actual = createHash("sha256").update(binary).digest("hex");
  if (actual !== expected) throw new Error("The downloaded yt-dlp binary failed its SHA-256 check.");

  const executablePath = path.join(toolsRoot, "yt-dlp", `yt-dlp${executableSuffix}`);
  writeFileSync(executablePath, binary, { mode: 0o755 });
  const [thirdParty, license] = await Promise.all([
    download(`https://raw.githubusercontent.com/yt-dlp/yt-dlp/${ytdlpVersion}/THIRD_PARTY_LICENSES.txt`),
    download(`https://raw.githubusercontent.com/yt-dlp/yt-dlp/${ytdlpVersion}/LICENSE`),
  ]);
  writeFileSync(path.join(toolsRoot, "yt-dlp", "THIRD_PARTY_LICENSES.txt"), thirdParty);
  writeFileSync(path.join(toolsRoot, "yt-dlp", "LICENSE"), license);
  writeFileSync(path.join(toolsRoot, "yt-dlp", "BUILDINFO.txt"), `yt-dlp ${ytdlpVersion}\nAsset: ${ytdlpAsset}\nSHA-256: ${actual}\nLicense: GPL-3.0-or-later (standalone PyInstaller build)\nSource: https://github.com/yt-dlp/yt-dlp/tree/${ytdlpVersion}\n`);
  log(`Prepared checksum-verified yt-dlp ${ytdlpVersion} (${architecture}).`);
}

async function prepareCaBundle() {
  const certificateDirectory = path.join(toolsRoot, "ffmpeg", "certificates");
  mkdirSync(certificateDirectory, { recursive: true });

  // OpenSSL does not automatically use the macOS Keychain. Bundle curl's
  // Mozilla-derived CA roots and verify the downloaded PEM with its checksum.
  const [bundle, checksum] = await Promise.all([
    download("https://curl.se/ca/cacert.pem"),
    download("https://curl.se/ca/cacert.pem.sha256"),
  ]);
  const expectedDigest = checksum.toString("utf8").match(/\b([a-f0-9]{64})\b/i)?.[1]?.toLowerCase();
  if (!expectedDigest) throw new Error("The CA bundle publisher did not provide a valid SHA-256 checksum.");
  const actualDigest = createHash("sha256").update(bundle).digest("hex");
  if (actualDigest !== expectedDigest) throw new Error("The downloaded CA certificate bundle failed its SHA-256 check.");
  const pem = bundle.toString("utf8");
  const certificateCount = pem.match(/-----BEGIN CERTIFICATE-----/g)?.length ?? 0;
  if (bundle.length < 100_000 || certificateCount < 50) {
    throw new Error("The downloaded CA certificate bundle is unexpectedly small or incomplete.");
  }

  writeFileSync(path.join(certificateDirectory, "cacert.pem"), bundle);
  writeFileSync(
    path.join(certificateDirectory, "BUILDINFO.txt"),
    `Mozilla-derived CA certificate bundle from curl.se/ca/cacert.pem\nSHA-256: ${actualDigest}\nCertificates: ${certificateCount}\nLicense: Mozilla Public License 2.0 (MPL-2.0)\nSource and license details: https://curl.se/docs/caextract.html\n`,
  );
  const licenseDirectory = path.join(toolsRoot, "ffmpeg", "LICENSES");
  mkdirSync(licenseDirectory, { recursive: true });
  writeFileSync(
    path.join(licenseDirectory, "CA-BUNDLE-MPL-2.0.txt"),
    "The CA bundle is extracted from Mozilla's trusted CA store and distributed by curl.se. It is licensed under the Mozilla Public License 2.0 (MPL-2.0). See https://curl.se/docs/caextract.html and https://www.mozilla.org/en-US/MPL/2.0/.\n",
  );
  log(`Prepared SHA-256-verified Mozilla CA bundle (${certificateCount} certificates).`);
}

async function main() {
  if (platform !== "darwin" && platform !== "win32" && platform !== "linux") {
    throw new Error(`Bundled tools are prepared for macOS, Windows, and Linux, not ${platform}.`);
  }
  if (platform === "win32" && architecture !== "x64" && architecture !== "arm64") {
    throw new Error(`Unsupported Windows architecture: ${architecture}.`);
  }
  if (platform === "darwin" && architecture !== "x64" && architecture !== "arm64") {
    throw new Error(`Unsupported macOS architecture: ${architecture}.`);
  }
  if (platform === "linux" && architecture !== "x64" && architecture !== "arm64") {
    throw new Error(`Unsupported Linux architecture: ${architecture}.`);
  }
  if (platform === "linux" && target && !target.endsWith("linux-gnu")) {
    throw new Error(`Bundled Linux FFmpeg currently targets glibc Linux, not ${target}.`);
  }
  if (platform === "linux" && !target && !process.report?.getReport?.().header?.glibcVersionRuntime) {
    throw new Error("Bundled Linux FFmpeg requires glibc; musl-based Linux is not currently supported.");
  }

  if (prepareDirectory()) return;
  if (platform === "darwin") ensureMacFfmpeg();
  else if (platform === "win32") await ensureWindowsFfmpeg();
  else await ensureLinuxFfmpeg();
  await prepareYtDlp();
  await prepareCaBundle();
  writeFileSync(path.join(toolsRoot, ".target-version"), `${platform}/${architecture}/${toolSetVersion}`);
  log(`Tools staged under ${path.relative(projectRoot, toolsRoot)} for ${platform}/${architecture}.`);
}

main().catch((error) => {
  process.stderr.write(`[bundled-tools] ERROR: ${error.message}\n`);
  process.exitCode = 1;
});
