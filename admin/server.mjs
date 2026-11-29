/*
 * FireTech E&C — Hệ thống Quản trị Nội dung (CMS) & Khách hàng (CRM) chuẩn quốc tế
 * Kiến trúc: Hybrid Static + API Admin
 *   - Public API:
 *       POST /api/register          : Nhận thông tin trao đổi/đăng ký từ trang chủ (chống spam, lưu SQLite, bắn Webhook Telegram)
 *   - Admin API (Bảo vệ bằng JWT + Rate-limit chống brute-force + Phân quyền Admin / Editor + Audit Log):
 *       POST /api/admin/login       : Đăng nhập
 *       GET  /api/admin/overview    : Thống kê tổng quan KPI (Leads, Tin tức, Thư viện, Đề tài, Tình huống, Media, Lịch sử xuất bản)
 *       GET/PATCH/DELETE /api/admin/leads : Quản lý CRM (lọc trạng thái, ghi chú tư vấn, xuất CSV)
 *       GET/POST/PUT/DELETE /api/admin/news : Quản trị Tin tức Markdown (kèm hẹn giờ đăng, kiểm tra chuẩn SEO)
 *       GET/PUT /api/admin/library  : Quản trị Thư viện mở (Công thức, Bảng tính Excel .xlsx, Bài viết, Mẫu/Checklist, Tiêu chuẩn)
 *       POST /api/admin/excel       : Tải lên file Excel .xlsx và tự động nhúng Base64 (dong-goi-xlsx.mjs)
 *       GET/PUT /api/admin/topics   : Quản trị Đề tài NCKH
 *       GET/PUT /api/admin/scenarios: Quản trị 5+ Tình huống mô phỏng (Case Studies)
 *       GET/PUT /api/admin/media    : Quản trị 28+ Vị trí Media (Ảnh/Video/YouTube)
 *       POST /api/admin/upload      : Tải ảnh/video lên, tự động chuyển ảnh sang chuẩn WebP và đo kích thước width/height
 *       GET/PUT /api/admin/config   : Quản trị Cấu hình Liên hệ, Nhóm Zalo, Khóa học, Webhook Telegram & GitHub Token
 *       GET/POST/DELETE /api/admin/users : Quản lý tài khoản Admin / Editor & Đổi mật khẩu
 *       GET  /api/admin/audit       : Nhật ký hoạt động (Audit Log)
 *       POST /api/admin/publish     : 1-Click Publish có Quality Gate (tao-tin-tuc -> tsc -> kiem-so-lieu -> bundle -> ghep-site)
 *       GET/POST /api/admin/snapshots : Danh sách bản sao lưu & Khôi phục (Rollback)
 *       POST /api/admin/git-sync    : Đồng bộ mã nguồn lên GitHub (Conventional Commits)
 */
import http from "node:http"
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { execFileSync, spawnSync } from "node:child_process"
import { DatabaseSync } from "node:sqlite"

const ADMIN_DIR = import.meta.dirname
const REPO_DIR = path.resolve(ADMIN_DIR, "..")
const WEB_DIR = path.join(REPO_DIR, "web")
const DATA_DIR = path.join(ADMIN_DIR, "data")
const SNAP_DIR = path.join(DATA_DIR, "snapshots")
const SITE_OUT_DIR = process.env.FIRETECH_SITE_OUT || path.join(WEB_DIR, "site")
const PORT = Number(process.env.FIRETECH_ADMIN_PORT || 8096)

fs.mkdirSync(DATA_DIR, { recursive: true })
fs.mkdirSync(SNAP_DIR, { recursive: true })

/* ================================================================ 1. CSDL SQLite (CRM, Users, Audit, Settings) */
const db = new DatabaseSync(path.join(DATA_DIR, "firetech_admin.sqlite"))
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'admin',
    display_name TEXT NOT NULL DEFAULT 'Quản trị viên',
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS leads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    course TEXT DEFAULT '',
    note TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'new',
    admin_note TEXT DEFAULT '',
    ip TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT NOT NULL,
    detail TEXT DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS publish_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    status TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    log TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`)

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex")
}

// Khởi tạo tài khoản admin mặc định nếu chưa có
const userCount = db.prepare("SELECT COUNT(*) as c FROM users").get().c
if (userCount === 0) {
  const defaultPass = process.env.FIRETECH_ADMIN_PASS || "Firetech@2026"
  const salt = crypto.randomBytes(16).toString("hex")
  const hash = hashPassword(defaultPass, salt)
  db.prepare(
    "INSERT INTO users (username, password_hash, salt, role, display_name, created_at) VALUES (?, ?, ?, 'admin', 'Quản trị viên chính', ?)"
  ).run("admin", hash, salt, new Date().toISOString())
}

function getSetting(key, fallback = "") {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key)
  return row ? row.value : fallback
}
function setSetting(key, value) {
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(value))
}

let jwtSecret = getSetting("jwt_secret")
if (!jwtSecret) {
  jwtSecret = crypto.randomBytes(32).toString("hex")
  setSetting("jwt_secret", jwtSecret)
}

function logAudit(username, action, target, detail = "") {
  db.prepare("INSERT INTO audit_logs (username, action, target, detail, created_at) VALUES (?, ?, ?, ?, ?)").run(
    username,
    action,
    target,
    detail,
    new Date().toISOString()
  )
}

/* ================================================================ 2. JWT & Rate-Limiter chống Brute-Force */
function signJwt(payload, expiresInSec = 86400 * 7) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + expiresInSec })).toString("base64url")
  const sig = crypto.createHmac("sha256", jwtSecret).update(`${header}.${body}`).digest("base64url")
  return `${header}.${body}.${sig}`
}

function verifyJwt(token) {
  if (!token) return null
  const parts = token.split(".")
  if (parts.length !== 3) return null
  const [header, body, sig] = parts
  const expected = crypto.createHmac("sha256", jwtSecret).update(`${header}.${body}`).digest("base64url")
  if (sig !== expected) return null
  try {
    const data = JSON.parse(Buffer.from(body, "base64url").toString("utf8"))
    if (data.exp && data.exp < Math.floor(Date.now() / 1000)) return null
    return data
  } catch {
    return null
  }
}

const loginAttempts = new Map() // ip -> { count, lockedUntil }
const leadRateLimit = new Map() // ip -> timestamp[]

function checkLoginRateLimit(ip) {
  const rec = loginAttempts.get(ip)
  if (!rec) return { ok: true }
  if (rec.lockedUntil && Date.now() < rec.lockedUntil) {
    const waitSec = Math.ceil((rec.lockedUntil - Date.now()) / 1000)
    return { ok: false, msg: `Nhập sai quá 5 lần. Vui lòng thử lại sau ${waitSec} giây.` }
  }
  return { ok: true }
}
function recordLoginFailure(ip) {
  const rec = loginAttempts.get(ip) || { count: 0, lockedUntil: 0 }
  rec.count += 1
  if (rec.count >= 5) {
    rec.lockedUntil = Date.now() + 5 * 60 * 1000
    rec.count = 0
  }
  loginAttempts.set(ip, rec)
}

/* ================================================================ 3. Đọc / Ghi các tệp dữ liệu TypeScript & Markdown */
async function loadTsModule(relPath) {
  const fullPath = path.join(WEB_DIR, relPath)
  const stat = fs.statSync(fullPath)
  const url = `file://${fullPath.replace(/\\/g, "/")}?t=${stat.mtimeMs}-${Math.random()}`
  return await import(url)
}

async function readSiteContent() {
  const cfgMod = await loadTsModule("src/data/config.ts")
  const libMod = await loadTsModule("src/data/library.ts")
  const topMod = await loadTsModule("src/data/topics.ts")
  const scnMod = await loadTsModule("src/data/scenarios.ts")
  const medMod = await loadTsModule("src/data/media.ts")
  return {
    config: cfgMod.config,
    docs: libMod.docs,
    docTags: libMod.docTags,
    topics: topMod.topics,
    scenarios: scnMod.scenarios,
    mediaSlots: medMod.mediaSlots,
  }
}

function writeConfigTs(cfg) {
  const ts = `/*
 * CẤU HÌNH: nơi duy nhất cần sửa để thay thông tin của đơn vị.
 */
export interface Contact {
  phoneDisplay: string
  phoneTel: string
  email: string
  zalo: string
  address: string
}

export interface ZaloGroup {
  name: string
  desc: string
  url: string
}

export interface Plan {
  id: string
  name: string
  tagline: string
  badge?: string
  featured?: boolean
  price: number
  schedule: string
  features: string[]
}

export interface SiteConfig {
  brand: { name: string; domain: string }
  contact: Contact
  registerEndpoint: string
  zaloGroups: ZaloGroup[]
  plans: Plan[]
}

export const config: SiteConfig = ${JSON.stringify(cfg, null, 2)}
`
  fs.writeFileSync(path.join(WEB_DIR, "src/data/config.ts"), ts, "utf8")
  // Đồng bộ cả assets/js/config.js cho bản tĩnh dự phòng
  const js = `window.FIRETECH_CONFIG = ${JSON.stringify(cfg, null, 2)};\n`
  fs.writeFileSync(path.join(REPO_DIR, "assets/js/config.js"), js, "utf8")
}

function writeLibraryTs(docs) {
  const ts = `/* Thư viện tài liệu mở: công thức (có máy tính nhanh), bảng tính Excel, bài viết, mẫu kịch bản/checklist và danh mục tiêu chuẩn. */
export type DocType = "formula" | "excel" | "article" | "template" | "standard"
export type DocTag = "FDS" | "Khói và nhiệt" | "Thoát nạn" | "Pathfinder" | "Revit/BIM" | "Tiêu chuẩn"

interface DocBase {
  id: string
  title: string
  desc: string
  tags: DocTag[]
}

export interface FormulaDoc extends DocBase {
  type: "formula"
  formula: string
  note: string
  calc: string
}

export interface ExcelDoc extends DocBase {
  type: "excel"
  file: string
}

export interface ArticleDoc extends DocBase {
  type: "article"
  read: string
  body: string[]
}

export interface TemplateDoc extends DocBase {
  type: "template"
  read: string
  items: string[]
}

export interface StandardDoc extends DocBase {
  type: "standard"
  code: string
  scope: string
}

export type Doc = FormulaDoc | ExcelDoc | ArticleDoc | TemplateDoc | StandardDoc
export type ReadableDoc = ArticleDoc | TemplateDoc

export const TYPE_LABEL: Record<DocType, string> = {
  formula: "Công thức",
  excel: "Bảng tính Excel",
  article: "Bài viết",
  template: "Mẫu và checklist",
  standard: "Tiêu chuẩn",
}

export const docTags: DocTag[] = ["FDS", "Khói và nhiệt", "Thoát nạn", "Pathfinder", "Revit/BIM", "Tiêu chuẩn"]

export const docs: Doc[] = ${JSON.stringify(docs, null, 2)}
`
  fs.writeFileSync(path.join(WEB_DIR, "src/data/library.ts"), ts, "utf8")
}

function writeTopicsTs(topics) {
  const ts = `/* Đề tài nghiên cứu khoa học cho sinh viên. Thêm phần tử vào mảng là danh sách, bộ lọc và số liệu tự cập nhật. */
export type Field = "PCCC" | "Kiến trúc"
export type Tool = "PyroSim" | "FDS" | "Pathfinder"

export interface Topic {
  id: string
  title: string
  field: Field
  tools: Tool[]
  summary: string
  outcomes: string[]
  standards: string
}

export const topics: Topic[] = ${JSON.stringify(topics, null, 2)}
`
  fs.writeFileSync(path.join(WEB_DIR, "src/data/topics.ts"), ts, "utf8")
}

function writeScenariosTs(scenarios) {
  const ts = `/*
 * Năm tình huống mô phỏng, tóm tắt ở mức khái quát từ báo cáo dự án của đội ngũ FireTech E&C.
 */
export interface Scenario {
  id: string
  name: string
  overview: { content: string; conclusion: string }
  context: string
  simulation: string[]
  observations: string[]
  lessons: string[]
  extra?: string
}

export const scenarios: Scenario[] = ${JSON.stringify(scenarios, null, 2)}
`
  fs.writeFileSync(path.join(WEB_DIR, "src/data/scenarios.ts"), ts, "utf8")
}

function writeMediaOverrides(overrides) {
  // Đọc media.ts hoặc lưu vào mediaSlots trực tiếp nếu quản trị viên thay đổi bất kỳ slot nào
  const ts = `/*
 * VỊ TRÍ ẢNH VÀ VIDEO (Được quản lý từ Hệ thống Quản trị FireTech E&C).
 */
import { LOGO } from "./logo.ts"

export type MediaKind = "image" | "video" | "embed" | "youtube"

export interface MediaSlotDef {
  id: string
  kind: MediaKind
  purpose: string
  ratio: string
  recommended: string
  src: string
  poster?: string
  alt?: string
  caption?: string
  href?: string
  label?: string
  fit?: "cover" | "contain"
  width?: number
  height?: number
}

const rawSlots: MediaSlotDef[] = ${JSON.stringify(overrides, null, 2)}

export const mediaSlots: MediaSlotDef[] = rawSlots.map((s) =>
  s.id === "logo" ? { ...s, src: LOGO.src, width: LOGO.width, height: LOGO.height, ratio: \`\${LOGO.width}/\${LOGO.height}\` } : s
)

const byId = new Map(mediaSlots.map((s) => [s.id, s]))

export function slotSrc(id: string): MediaSlotDef | null {
  const d = getSlot(id)
  return d.src.trim() ? d : null
}

export function getSlot(id: string): MediaSlotDef {
  const s = byId.get(id)
  if (!s) throw new Error(\`Chưa khai báo vị trí media "\${id}" trong data/media.ts\`)
  return s
}
`
  fs.writeFileSync(path.join(WEB_DIR, "src/data/media.ts"), ts, "utf8")
}

/* ================================================================ 4. Quản trị Tin tức Markdown (web/tin-tuc/*.md) */
const NEWS_DIR = path.join(WEB_DIR, "tin-tuc")

function parseNewsMd(file) {
  const raw = fs.readFileSync(path.join(NEWS_DIR, file), "utf8").replace(/\r\n/g, "\n")
  const m = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/)
  if (!m) return null
  const meta = {}
  for (const line of m[1].split("\n")) {
    const t = line.trim()
    if (!t || t.startsWith("#")) continue
    const idx = t.indexOf(":")
    if (idx < 0) continue
    const k = t.slice(0, idx).trim()
    let v = t.slice(idx + 1).trim()
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
    meta[k] = v
  }
  const fnMatch = file.match(/^(\d{4}-\d{2}-\d{2})-([a-z0-9-]+)\.md$/)
  return {
    file,
    date: meta.ngay || (fnMatch ? fnMatch[1] : ""),
    slug: fnMatch ? fnMatch[2] : file.replace(/\.md$/, ""),
    title: meta.tieu_de || "",
    summary: meta.tom_tat || "",
    image: meta.anh || "",
    imageAlt: meta.anh_alt || "",
    tag: meta.nhan || "",
    source: meta.nguon || "",
    body: m[2].trim(),
  }
}

function listNewsFiles() {
  if (!fs.existsSync(NEWS_DIR)) return []
  return fs
    .readdirSync(NEWS_DIR)
    .filter((f) => f.endsWith(".md") && !f.startsWith("_") && f.toLowerCase() !== "readme.md")
    .map(parseNewsMd)
    .filter(Boolean)
    .sort((a, b) => (b.date + b.file).localeCompare(a.date + a.file))
}

function saveNewsMd({ date, slug, title, summary, image, imageAlt, tag, source, body, oldFile }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Ngày phải có định dạng YYYY-MM-DD.")
  const cleanSlug = String(slug || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "d")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
  if (!cleanSlug) throw new Error("Slug không hợp lệ (chỉ gồm chữ thường không dấu, số và gạch ngang).")
  if (!title?.trim()) throw new Error("Tiêu đề không được để trống.")
  if (!summary?.trim()) throw new Error("Tóm tắt không được để trống.")
  if (image?.trim() && !imageAlt?.trim()) throw new Error("Khi có ảnh bìa, bắt buộc phải nhập mô tả ảnh (anh_alt) bằng tiếng Việt.")
  if (!body?.trim()) throw new Error("Nội dung bài viết không được để trống.")

  const newFile = `${date}-${cleanSlug}.md`
  const lines = ["---", `tieu_de: ${title.trim().replace(/\n/g, " ")}`, `ngay: ${date}`, `tom_tat: ${summary.trim().replace(/\n/g, " ")}`]
  if (tag?.trim()) lines.push(`nhan: ${tag.trim()}`)
  if (image?.trim()) {
    lines.push(`anh: ${image.trim()}`)
    lines.push(`anh_alt: ${imageAlt.trim()}`)
  }
  if (source?.trim()) lines.push(`nguon: ${source.trim()}`)
  lines.push("---", "", body.trim(), "")

  if (oldFile && oldFile !== newFile && fs.existsSync(path.join(NEWS_DIR, oldFile))) {
    fs.unlinkSync(path.join(NEWS_DIR, oldFile))
  }
  fs.writeFileSync(path.join(NEWS_DIR, newFile), lines.join("\n"), "utf8")
  return newFile
}

/* ================================================================ 5. Xử lý tải ảnh tự động chuyển WebP & Đo kích thước */
function convertImageToWebp(inputBuf, destPath) {
  const tmpIn = path.join(DATA_DIR, `upload_${Date.now()}_${Math.random().toString(36).slice(2)}`)
  fs.writeFileSync(tmpIn, inputBuf)
  const pyScript = `
import sys
from PIL import Image
im = Image.open(sys.argv[1])
if im.mode not in ('RGB', 'RGBA'):
    im = im.convert('RGBA' if 'A' in im.getbands() else 'RGB')
max_w = 1600
if im.width > max_w:
    new_h = int(round(im.height * (max_w / im.width)))
    im = im.resize((max_w, new_h), Image.Resampling.LANCZOS)
im.save(sys.argv[2], 'WEBP', quality=84, method=6)
print(f"{im.width}x{im.height}")
`
  try {
    const pyCmd = process.platform === "win32" ? "python" : "python3"
    const out = execFileSync(pyCmd, ["-c", pyScript, tmpIn, destPath], { encoding: "utf8" }).trim()
    const [w, h] = out.split("x").map(Number)
    return { width: w, height: h, size: fs.statSync(destPath).size }
  } finally {
    fs.rmSync(tmpIn, { force: true })
  }
}

/* ================================================================ 6. Snapshot Sao lưu & Bộ Xuất bản Quality Gate */
function createSnapshot(label = "auto") {
  const id = `${new Date().toISOString().replace(/[:.]/g, "-")}_${label.replace(/[^a-zA-Z0-9_-]/g, "")}`
  const dir = path.join(SNAP_DIR, id)
  fs.mkdirSync(path.join(dir, "data"), { recursive: true })
  fs.mkdirSync(path.join(dir, "tin-tuc"), { recursive: true })
  for (const f of ["config.ts", "library.ts", "topics.ts", "scenarios.ts", "media.ts", "files.ts"]) {
    const p = path.join(WEB_DIR, "src/data", f)
    if (fs.existsSync(p)) fs.copyFileSync(p, path.join(dir, "data", f))
  }
  if (fs.existsSync(NEWS_DIR)) {
    for (const f of fs.readdirSync(NEWS_DIR)) {
      if (f.endsWith(".md")) fs.copyFileSync(path.join(NEWS_DIR, f), path.join(dir, "tin-tuc", f))
    }
  }
  // Giữ tối đa 20 bản snapshot gần nhất
  const all = fs.readdirSync(SNAP_DIR).sort().reverse()
  for (const old of all.slice(20)) {
    fs.rmSync(path.join(SNAP_DIR, old), { recursive: true, force: true })
  }
  return id
}

function restoreSnapshot(id) {
  const dir = path.join(SNAP_DIR, path.basename(id))
  if (!fs.existsSync(dir)) throw new Error("Không tìm thấy bản sao lưu này.")
  for (const f of fs.readdirSync(path.join(dir, "data"))) {
    fs.copyFileSync(path.join(dir, "data", f), path.join(WEB_DIR, "src/data", f))
  }
  if (fs.existsSync(path.join(dir, "tin-tuc"))) {
    for (const f of fs.readdirSync(NEWS_DIR)) {
      if (f.endsWith(".md") && !f.startsWith("_") && f.toLowerCase() !== "readme.md") {
        fs.unlinkSync(path.join(NEWS_DIR, f))
      }
    }
    for (const f of fs.readdirSync(path.join(dir, "tin-tuc"))) {
      fs.copyFileSync(path.join(dir, "tin-tuc", f), path.join(NEWS_DIR, f))
    }
  }
}

let isPublishing = false
function runPublishPipeline(username = "system") {
  if (isPublishing) throw new Error("Hệ thống đang trong quá trình xuất bản, vui lòng đợi vài giây.")
  isPublishing = true
  const t0 = Date.now()
  const logs = []
  const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm"

  try {
    createSnapshot("pre-publish")
    const steps = [
      { name: "1. Sinh dữ liệu & kiểm định Tin tức (tao-tin-tuc)", cmd: "node", args: ["scripts/tao-tin-tuc.mjs"], cwd: WEB_DIR },
      { name: "2. Kiểm tra kiểu TypeScript (tsc -b)", cmd: pnpmCmd, args: ["exec", "tsc", "-b"], cwd: WEB_DIR },
      { name: "3. Kiểm định số liệu kỹ thuật (kiem-so-lieu)", cmd: "node", args: ["scripts/kiem-so-lieu.ts"], cwd: WEB_DIR },
      { name: "4. Đóng gói giao diện React (dong-goi.mjs)", cmd: "node", args: ["scripts/dong-goi.mjs"], cwd: WEB_DIR },
      { name: "5. Ghép thư mục xuất bản & kiểm tra SEO (ghep-site.mjs)", cmd: "node", args: ["scripts/ghep-site.mjs", SITE_OUT_DIR], cwd: WEB_DIR },
    ]

    for (const s of steps) {
      logs.push(`=== ${s.name} ===`)
      const res = spawnSync(s.cmd, s.args, { cwd: s.cwd, encoding: "utf8", shell: process.platform === "win32" })
      if (res.stdout) logs.push(res.stdout.trim())
      if (res.stderr) logs.push(res.stderr.trim())
      if (res.status !== 0) {
        throw new Error(`Bước "${s.name}" thất bại (mã thoát ${res.status}). Website chính vẫn giữ nguyên bản an toàn trước đó.`)
      }
    }

    const duration = Date.now() - t0
    const fullLog = logs.join("\n")
    db.prepare("INSERT INTO publish_logs (username, status, duration_ms, log, created_at) VALUES (?, 'ok', ?, ?, ?)").run(
      username,
      duration,
      fullLog,
      new Date().toISOString()
    )
    logAudit(username, "PUBLISH", "website", `Xuất bản thành công (${(duration / 1000).toFixed(1)}s)`)
    return { ok: true, durationMs: duration, log: fullLog }
  } catch (err) {
    const duration = Date.now() - t0
    logs.push(`LỖI: ${err.message}`)
    const fullLog = logs.join("\n")
    db.prepare("INSERT INTO publish_logs (username, status, duration_ms, log, created_at) VALUES (?, 'error', ?, ?, ?)").run(
      username,
      duration,
      fullLog,
      new Date().toISOString()
    )
    logAudit(username, "PUBLISH_ERROR", "website", err.message)
    return { ok: false, durationMs: duration, error: err.message, log: fullLog }
  } finally {
    isPublishing = false
  }
}

/* ================================================================ 7. Thông báo Telegram Webhook khi có khách hàng mới */
async function sendTelegramAlert(lead) {
  const botToken = getSetting("telegram_bot_token")
  const chatId = getSetting("telegram_chat_id")
  if (!botToken || !chatId) return
  const text = [
    `🔥 *ĐĂNG KÝ TRAO ĐỔI MỚI — FireTech E&C*`,
    `• *Họ tên:* ${lead.name}`,
    `• *SĐT:* \`${lead.phone}\` ([Mở Zalo](https://zalo.me/${lead.phone.replace(/^\+84/, "0")}))`,
    lead.note ? `• *Nội dung:* ${lead.note}` : `• *Nội dung:* (Không ghi chú)`,
    `• *Thời gian:* ${new Date(lead.created_at).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" })}`,
  ].join("\n")
  try {
    await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: "Markdown" }),
    })
  } catch {
    // Bỏ qua lỗi mạng khi gửi thông báo phụ
  }
}

/* ================================================================ 8. HTTP Server & Router */
function readBody(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on("data", (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        reject(new Error("Dữ liệu tải lên vượt quá dung lượng cho phép (25 MB)."))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  })
  res.end(body)
}

function getAuthUser(req) {
  const auth = req.headers.authorization || ""
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : ""
  return verifyJwt(token)
}

function getClientIp(req) {
  return (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").toString().split(",")[0].trim()
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`)
    const pathname = url.pathname

    if (req.method === "OPTIONS") {
      sendJson(res, 200, { ok: true })
      return
    }

    /* ---------------- Phục vụ giao diện Web Admin tĩnh tại /admin và /admin/ ---------------- */
    if ((req.method === "GET" || req.method === "HEAD") && (pathname === "/admin" || pathname === "/admin/" || pathname === "/admin/index.html")) {
      const htmlPath = path.join(ADMIN_DIR, "index.html")
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" })
      res.end(req.method === "HEAD" ? "" : fs.readFileSync(htmlPath, "utf8"))
      return
    }

    /* ---------------- PUBLIC API: Nhận đăng ký từ trang chủ (/api/register) ---------------- */
    if (req.method === "POST" && pathname === "/api/register") {
      const ip = getClientIp(req)
      const now = Date.now()
      const recent = (leadRateLimit.get(ip) || []).filter((t) => now - t < 60000)
      if (recent.length >= 5) {
        sendJson(res, 429, { error: "Bạn gửi quá nhiều yêu cầu, vui lòng thử lại sau 1 phút." })
        return
      }
      recent.push(now)
      leadRateLimit.set(ip, recent)

      const raw = await readBody(req, 64 * 1024)
      const body = JSON.parse(raw || "{}")
      const name = String(body.name || "").trim()
      const phone = String(body.phone || "").replace(/[\s.\-()]/g, "")
      const course = String(body.course || "").trim()
      const note = String(body.note || "").trim()
      if (!name || !/^(\+84|84|0)(3|5|7|8|9)\d{8}$/.test(phone)) {
        sendJson(res, 400, { error: "Họ tên hoặc số điện thoại không hợp lệ." })
        return
      }
      const createdAt = new Date().toISOString()
      const info = db
        .prepare("INSERT INTO leads (name, phone, course, note, status, ip, created_at, updated_at) VALUES (?, ?, ?, ?, 'new', ?, ?, ?)")
        .run(name, phone, course, note, ip, createdAt, createdAt)
      const lead = { id: Number(info.lastInsertRowid), name, phone, course, note, created_at: createdAt }
      sendTelegramAlert(lead)
      sendJson(res, 200, { ok: true, id: lead.id })
      return
    }

    /* ---------------- ADMIN LOGIN (/api/admin/login) ---------------- */
    if (req.method === "POST" && pathname === "/api/admin/login") {
      const ip = getClientIp(req)
      const check = checkLoginRateLimit(ip)
      if (!check.ok) {
        sendJson(res, 429, { error: check.msg })
        return
      }
      const body = JSON.parse((await readBody(req, 32 * 1024)) || "{}")
      const username = String(body.username || "").trim()
      const password = String(body.password || "")
      const user = db.prepare("SELECT * FROM users WHERE username = ?").get(username)
      if (!user || hashPassword(password, user.salt) !== user.password_hash) {
        recordLoginFailure(ip)
        sendJson(res, 401, { error: "Tên đăng nhập hoặc mật khẩu không đúng." })
        return
      }
      loginAttempts.delete(ip)
      const token = signJwt({ id: user.id, username: user.username, role: user.role, displayName: user.display_name })
      logAudit(user.username, "LOGIN", "auth", `Đăng nhập từ IP ${ip}`)
      sendJson(res, 200, {
        ok: true,
        token,
        user: { id: user.id, username: user.username, role: user.role, displayName: user.display_name },
      })
      return
    }

    /* ---------------- Tất cả các endpoint /api/admin/* bên dưới đều yêu cầu JWT ---------------- */
    if (pathname.startsWith("/api/admin/")) {
      const authUser = getAuthUser(req)
      if (!authUser) {
        sendJson(res, 401, { error: "Phiên đăng nhập hết hạn hoặc chưa đăng nhập." })
        return
      }

      // 1. Tổng quan KPI (/api/admin/overview)
      if (req.method === "GET" && pathname === "/api/admin/overview") {
        const content = await readSiteContent()
        const news = listNewsFiles()
        const leadStats = db
          .prepare(
            `SELECT
              COUNT(*) as total,
              SUM(CASE WHEN status = 'new' THEN 1 ELSE 0 END) as new_count,
              SUM(CASE WHEN status = 'contacted' THEN 1 ELSE 0 END) as contacted_count,
              SUM(CASE WHEN status = 'consulting' THEN 1 ELSE 0 END) as consulting_count,
              SUM(CASE WHEN status = 'enrolled' THEN 1 ELSE 0 END) as enrolled_count
            FROM leads`
          )
          .get()
        const lastPub = db.prepare("SELECT * FROM publish_logs ORDER BY id DESC LIMIT 1").get()
        const recentAudit = db.prepare("SELECT * FROM audit_logs ORDER BY id DESC LIMIT 10").all()
        const emptyMedia = content.mediaSlots.filter((m) => !m.src || !m.src.trim()).length

        sendJson(res, 200, {
          user: authUser,
          kpi: {
            leadsTotal: leadStats.total || 0,
            leadsNew: leadStats.new_count || 0,
            leadsContacted: leadStats.contacted_count || 0,
            leadsConsulting: leadStats.consulting_count || 0,
            leadsEnrolled: leadStats.enrolled_count || 0,
            newsCount: news.length,
            docsCount: content.docs.length,
            topicsCount: content.topics.length,
            scenariosCount: content.scenarios.length,
            mediaTotal: content.mediaSlots.length,
            mediaEmpty: emptyMedia,
          },
          lastPublish: lastPub || null,
          recentAudit,
        })
        return
      }

      // 2. Quản lý CRM Leads (/api/admin/leads)
      if (pathname === "/api/admin/leads") {
        if (req.method === "GET") {
          const status = url.searchParams.get("status") || "all"
          const q = (url.searchParams.get("q") || "").trim().toLowerCase()
          let rows = db.prepare("SELECT * FROM leads ORDER BY id DESC").all()
          if (status !== "all") rows = rows.filter((r) => r.status === status)
          if (q) {
            rows = rows.filter(
              (r) =>
                r.name.toLowerCase().includes(q) ||
                r.phone.toLowerCase().includes(q) ||
                (r.note || "").toLowerCase().includes(q) ||
                (r.admin_note || "").toLowerCase().includes(q)
            )
          }
          sendJson(res, 200, { leads: rows })
          return
        }
        if (req.method === "PATCH") {
          const body = JSON.parse((await readBody(req)) || "{}")
          const id = Number(body.id)
          const status = String(body.status || "new")
          const adminNote = String(body.admin_note ?? "")
          db.prepare("UPDATE leads SET status = ?, admin_note = ?, updated_at = ? WHERE id = ?").run(
            status,
            adminNote,
            new Date().toISOString(),
            id
          )
          logAudit(authUser.username, "UPDATE_LEAD", `lead#${id}`, `Trạng thái: ${status}`)
          sendJson(res, 200, { ok: true })
          return
        }
        if (req.method === "DELETE") {
          const id = Number(url.searchParams.get("id"))
          db.prepare("DELETE FROM leads WHERE id = ?").run(id)
          logAudit(authUser.username, "DELETE_LEAD", `lead#${id}`, "Xóa liên hệ")
          sendJson(res, 200, { ok: true })
          return
        }
      }

      // 3. Quản trị Tin tức Markdown (/api/admin/news)
      if (pathname === "/api/admin/news") {
        if (req.method === "GET") {
          sendJson(res, 200, { news: listNewsFiles() })
          return
        }
        if (req.method === "POST" || req.method === "PUT") {
          const body = JSON.parse((await readBody(req)) || "{}")
          const savedFile = saveNewsMd(body)
          logAudit(authUser.username, body.oldFile ? "UPDATE_NEWS" : "CREATE_NEWS", savedFile, body.title)
          sendJson(res, 200, { ok: true, file: savedFile, news: listNewsFiles() })
          return
        }
        if (req.method === "DELETE") {
          const file = path.basename(url.searchParams.get("file") || "")
          const full = path.join(NEWS_DIR, file)
          if (file.endsWith(".md") && fs.existsSync(full)) {
            fs.unlinkSync(full)
            logAudit(authUser.username, "DELETE_NEWS", file, "Xóa bài tin tức")
          }
          sendJson(res, 200, { ok: true, news: listNewsFiles() })
          return
        }
      }

      // 4. Quản trị Thư viện mở (/api/admin/library) & Tải file Excel (/api/admin/excel)
      if (pathname === "/api/admin/library") {
        if (req.method === "GET") {
          const content = await readSiteContent()
          const dlDir = path.join(REPO_DIR, "assets/downloads")
          const excelFiles = fs.existsSync(dlDir) ? fs.readdirSync(dlDir).filter((f) => f.endsWith(".xlsx")) : []
          sendJson(res, 200, { docs: content.docs, docTags: content.docTags, excelFiles })
          return
        }
        if (req.method === "PUT") {
          const body = JSON.parse((await readBody(req)) || "{}")
          if (!Array.isArray(body.docs)) throw new Error("Danh sách tài liệu không hợp lệ.")
          writeLibraryTs(body.docs)
          logAudit(authUser.username, "UPDATE_LIBRARY", "library.ts", `${body.docs.length} tài liệu`)
          sendJson(res, 200, { ok: true })
          return
        }
      }

      if (req.method === "POST" && pathname === "/api/admin/excel") {
        const body = JSON.parse((await readBody(req)) || "{}")
        const fileName = path.basename(String(body.fileName || "")).replace(/[^a-zA-Z0-9._-]/g, "-")
        if (!fileName.endsWith(".xlsx")) throw new Error("Chỉ chấp nhận tệp bảng tính .xlsx")
        const buf = Buffer.from(String(body.base64 || ""), "base64")
        const dlDir = path.join(REPO_DIR, "assets/downloads")
        fs.mkdirSync(dlDir, { recursive: true })
        fs.writeFileSync(path.join(dlDir, fileName), buf)
        // Chạy dong-goi-xlsx.mjs để cập nhật web/src/data/files.ts
        execFileSync("node", ["scripts/dong-goi-xlsx.mjs"], { cwd: WEB_DIR })
        logAudit(authUser.username, "UPLOAD_EXCEL", fileName, `${buf.length} bytes`)
        const excelFiles = fs.readdirSync(dlDir).filter((f) => f.endsWith(".xlsx"))
        sendJson(res, 200, { ok: true, fileName, excelFiles })
        return
      }

      // 5. Quản trị Đề tài NCKH (/api/admin/topics)
      if (pathname === "/api/admin/topics") {
        if (req.method === "GET") {
          const content = await readSiteContent()
          sendJson(res, 200, { topics: content.topics })
          return
        }
        if (req.method === "PUT") {
          const body = JSON.parse((await readBody(req)) || "{}")
          if (!Array.isArray(body.topics)) throw new Error("Danh sách đề tài không hợp lệ.")
          writeTopicsTs(body.topics)
          logAudit(authUser.username, "UPDATE_TOPICS", "topics.ts", `${body.topics.length} đề tài`)
          sendJson(res, 200, { ok: true })
          return
        }
      }

      // 6. Quản trị Tình huống mô phỏng (/api/admin/scenarios)
      if (pathname === "/api/admin/scenarios") {
        if (req.method === "GET") {
          const content = await readSiteContent()
          sendJson(res, 200, { scenarios: content.scenarios })
          return
        }
        if (req.method === "PUT") {
          const body = JSON.parse((await readBody(req)) || "{}")
          if (!Array.isArray(body.scenarios)) throw new Error("Danh sách tình huống không hợp lệ.")
          writeScenariosTs(body.scenarios)
          logAudit(authUser.username, "UPDATE_SCENARIOS", "scenarios.ts", `${body.scenarios.length} tình huống`)
          sendJson(res, 200, { ok: true })
          return
        }
      }

      // 7. Quản trị Media & Tải ảnh tự động chuyển WebP (/api/admin/media & /api/admin/upload)
      if (pathname === "/api/admin/media") {
        if (req.method === "GET") {
          const content = await readSiteContent()
          sendJson(res, 200, { mediaSlots: content.mediaSlots })
          return
        }
        if (req.method === "PUT") {
          const body = JSON.parse((await readBody(req)) || "{}")
          if (!Array.isArray(body.mediaSlots)) throw new Error("Danh sách vị trí media không hợp lệ.")
          writeMediaOverrides(body.mediaSlots)
          logAudit(authUser.username, "UPDATE_MEDIA", "media.ts", `${body.mediaSlots.length} vị trí`)
          sendJson(res, 200, { ok: true })
          return
        }
      }

      if (req.method === "POST" && pathname === "/api/admin/upload") {
        const body = JSON.parse((await readBody(req, 30 * 1024 * 1024)) || "{}")
        const folder = String(body.folder || "media").replace(/[^a-zA-Z0-9/_-]/g, "")
        const origName = path.basename(String(body.fileName || "image.png"))
        const baseName = origName
          .replace(/\.[^.]+$/, "")
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/đ/g, "d")
          .replace(/Đ/g, "d")
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, "-")
          .replace(/^-+|-+$/g, "") || `media-${Date.now()}`
        const ext = path.extname(origName).toLowerCase()
        const buf = Buffer.from(String(body.base64 || ""), "base64")
        const targetDir = path.join(WEB_DIR, "public", folder)
        fs.mkdirSync(targetDir, { recursive: true })

        if ([".jpg", ".jpeg", ".png", ".webp", ".bmp"].includes(ext)) {
          const outName = `${baseName}.webp`
          const destPath = path.join(targetDir, outName)
          const info = convertImageToWebp(buf, destPath)
          const relPath = `${folder}/${outName}`.replace(/\/+/g, "/")
          // Copy sang SITE_OUT_DIR ngay để xem trước tức thì
          const liveDest = path.join(SITE_OUT_DIR, relPath)
          fs.mkdirSync(path.dirname(liveDest), { recursive: true })
          fs.copyFileSync(destPath, liveDest)
          logAudit(authUser.username, "UPLOAD_IMAGE_WEBP", relPath, `${info.width}×${info.height} (${Math.round(info.size / 1024)} KB)`)
          sendJson(res, 200, { ok: true, src: relPath, width: info.width, height: info.height, size: info.size })
          return
        } else if ([".mp4", ".svg", ".pdf"].includes(ext)) {
          const outName = `${baseName}${ext}`
          const destPath = path.join(targetDir, outName)
          fs.writeFileSync(destPath, buf)
          const relPath = `${folder}/${outName}`.replace(/\/+/g, "/")
          const liveDest = path.join(SITE_OUT_DIR, relPath)
          fs.mkdirSync(path.dirname(liveDest), { recursive: true })
          fs.copyFileSync(destPath, liveDest)
          logAudit(authUser.username, "UPLOAD_MEDIA", relPath, `${Math.round(buf.length / 1024)} KB`)
          sendJson(res, 200, { ok: true, src: relPath, size: buf.length })
          return
        } else {
          throw new Error("Định dạng tệp không hỗ trợ. Chỉ chấp nhận JPG, PNG, WebP, SVG, MP4.")
        }
      }

      // 8. Cấu hình Website, Webhook Telegram & GitHub Token (/api/admin/config)
      if (pathname === "/api/admin/config") {
        if (req.method === "GET") {
          const content = await readSiteContent()
          sendJson(res, 200, {
            config: content.config,
            integrations: {
              telegramBotToken: getSetting("telegram_bot_token") ? "********" : "",
              telegramChatId: getSetting("telegram_chat_id"),
              githubToken: getSetting("github_token") ? "********" : "",
              githubRepo: getSetting("github_repo", "https://github.com/tung317782002/firetech-web.git"),
            },
          })
          return
        }
        if (req.method === "PUT") {
          if (authUser.role !== "admin") throw new Error("Chỉ Quản trị viên chính (Admin) mới có quyền thay đổi cấu hình hệ thống.")
          const body = JSON.parse((await readBody(req)) || "{}")
          if (body.config) {
            writeConfigTs(body.config)
          }
          if (body.integrations) {
            const ig = body.integrations
            if (ig.telegramBotToken && ig.telegramBotToken !== "********") setSetting("telegram_bot_token", ig.telegramBotToken.trim())
            if (ig.telegramChatId !== undefined) setSetting("telegram_chat_id", ig.telegramChatId.trim())
            if (ig.githubToken && ig.githubToken !== "********") setSetting("github_token", ig.githubToken.trim())
            if (ig.githubRepo) setSetting("github_repo", ig.githubRepo.trim())
          }
          logAudit(authUser.username, "UPDATE_CONFIG", "config.ts", "Cập nhật cấu hình đơn vị & tích hợp")
          sendJson(res, 200, { ok: true })
          return
        }
      }

      // 9. Quản lý Tài khoản Admin / Editor (/api/admin/users)
      if (pathname === "/api/admin/users") {
        if (req.method === "GET") {
          const users = db.prepare("SELECT id, username, role, display_name, created_at FROM users ORDER BY id ASC").all()
          sendJson(res, 200, { users })
          return
        }
        if (req.method === "POST") {
          const body = JSON.parse((await readBody(req)) || "{}")
          // Đổi mật khẩu của chính mình hoặc Admin tạo tài khoản mới
          if (body.action === "change_password") {
            const targetUser = authUser.role === "admin" && body.username ? body.username : authUser.username
            const newPass = String(body.newPassword || "")
            if (newPass.length < 6) throw new Error("Mật khẩu mới phải có ít nhất 6 ký tự.")
            const salt = crypto.randomBytes(16).toString("hex")
            const hash = hashPassword(newPass, salt)
            db.prepare("UPDATE users SET password_hash = ?, salt = ? WHERE username = ?").run(hash, salt, targetUser)
            logAudit(authUser.username, "CHANGE_PASSWORD", targetUser, "Đổi mật khẩu")
            sendJson(res, 200, { ok: true })
            return
          }
          if (authUser.role !== "admin") throw new Error("Chỉ Admin mới có quyền thêm tài khoản quản trị.")
          const uname = String(body.username || "").trim().toLowerCase()
          const pass = String(body.password || "")
          const role = body.role === "admin" ? "admin" : "editor"
          const dname = String(body.displayName || uname).trim()
          if (!/^[a-z0-9_.-]{3,32}$/.test(uname)) throw new Error("Tên đăng nhập chỉ gồm chữ thường, số, gạch dưới (3–32 ký tự).")
          if (pass.length < 6) throw new Error("Mật khẩu phải từ 6 ký tự trở lên.")
          const salt = crypto.randomBytes(16).toString("hex")
          const hash = hashPassword(pass, salt)
          db.prepare("INSERT INTO users (username, password_hash, salt, role, display_name, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
            uname,
            hash,
            salt,
            role,
            dname,
            new Date().toISOString()
          )
          logAudit(authUser.username, "CREATE_USER", uname, `Vai trò: ${role}`)
          sendJson(res, 200, { ok: true })
          return
        }
        if (req.method === "DELETE") {
          if (authUser.role !== "admin") throw new Error("Chỉ Admin mới có quyền xóa tài khoản.")
          const id = Number(url.searchParams.get("id"))
          const target = db.prepare("SELECT * FROM users WHERE id = ?").get(id)
          if (!target) throw new Error("Không tìm thấy tài khoản.")
          if (target.username === "admin") throw new Error("Không thể xóa tài khoản admin gốc.")
          db.prepare("DELETE FROM users WHERE id = ?").run(id)
          logAudit(authUser.username, "DELETE_USER", target.username, "Xóa tài khoản")
          sendJson(res, 200, { ok: true })
          return
        }
      }

      // 10. Nhật ký hoạt động & Lịch sử xuất bản (/api/admin/audit)
      if (req.method === "GET" && pathname === "/api/admin/audit") {
        const logs = db.prepare("SELECT * FROM audit_logs ORDER BY id DESC LIMIT 100").all()
        const publishes = db.prepare("SELECT * FROM publish_logs ORDER BY id DESC LIMIT 20").all()
        sendJson(res, 200, { logs, publishes })
        return
      }

      // 11. 1-Click Publish có Quality Gate (/api/admin/publish)
      if (req.method === "POST" && pathname === "/api/admin/publish") {
        const result = runPublishPipeline(authUser.username)
        sendJson(res, result.ok ? 200 : 400, result)
        return
      }

      // 12. Quản lý Bản sao lưu Snapshot & Rollback (/api/admin/snapshots)
      if (pathname === "/api/admin/snapshots") {
        if (req.method === "GET") {
          const list = fs.existsSync(SNAP_DIR) ? fs.readdirSync(SNAP_DIR).sort().reverse() : []
          sendJson(res, 200, { snapshots: list })
          return
        }
        if (req.method === "POST") {
          const body = JSON.parse((await readBody(req)) || "{}")
          if (body.action === "create") {
            const id = createSnapshot(body.label || "manual")
            logAudit(authUser.username, "CREATE_SNAPSHOT", id, "Tạo bản sao lưu thủ công")
            sendJson(res, 200, { ok: true, id })
            return
          }
          if (body.action === "restore") {
            if (authUser.role !== "admin") throw new Error("Chỉ Admin mới có quyền khôi phục bản sao lưu.")
            restoreSnapshot(body.id)
            logAudit(authUser.username, "RESTORE_SNAPSHOT", body.id, "Khôi phục dữ liệu từ bản sao lưu")
            const pub = runPublishPipeline(authUser.username)
            sendJson(res, 200, { ok: true, publish: pub })
            return
          }
        }
      }

      // 13. Đồng bộ GitHub (/api/admin/git-sync)
      if (req.method === "POST" && pathname === "/api/admin/git-sync") {
        if (authUser.role !== "admin") throw new Error("Chỉ Admin mới có quyền đồng bộ GitHub.")
        const body = JSON.parse((await readBody(req)) || "{}")
        const commitMsg = String(body.message || "content(web): cập nhật nội dung từ hệ thống quản trị FireTech E&C").trim()
        const ghToken = getSetting("github_token")
        const ghRepo = getSetting("github_repo", "https://github.com/tung317782002/firetech-web.git")

        const statusOut = execFileSync("git", ["status", "-s"], { cwd: REPO_DIR, encoding: "utf8" }).trim()
        if (!statusOut) {
          sendJson(res, 200, { ok: true, message: "Không có thay đổi mới nào cần commit." })
          return
        }
        execFileSync("git", ["add", "web/tin-tuc", "web/src/data", "web/public/media", "assets/downloads", "assets/js/config.js"], {
          cwd: REPO_DIR,
        })
        execFileSync("git", ["commit", "-m", commitMsg], { cwd: REPO_DIR })
        let pushResult = "Đã tạo commit cục bộ trên VPS (chưa cấu hình GitHub Token để push từ xa)."
        if (ghToken) {
          const authedUrl = ghRepo.replace("https://", `https://x-access-token:${ghToken}@`)
          execFileSync("git", ["push", authedUrl, "HEAD:main"], { cwd: REPO_DIR })
          pushResult = "Đã commit và push thành công lên GitHub (nhánh main)."
        }
        logAudit(authUser.username, "GIT_SYNC", "github", `${commitMsg} — ${pushResult}`)
        sendJson(res, 200, { ok: true, message: pushResult })
        return
      }
    }

    sendJson(res, 404, { error: "Không tìm thấy đường dẫn API." })
  } catch (err) {
    sendJson(res, 500, { error: err.message || "Lỗi máy chủ nội bộ." })
  }
})

server.listen(PORT, "0.0.0.0", () => {
  console.log(`FireTech E&C Admin API & CMS đang chạy tại http://0.0.0.0:${PORT}/admin/`)
})
