#!/usr/bin/env bash
# @dsh-pro/dsh-connect-godagent 一键安装脚本
#
# 用法（任选其一，[profile] 默认 web）：
#   curl -fsSL https://raw.githubusercontent.com/atorber/dsh-connect-godagent/main/install.sh | bash -s -- [profile]
# 或克隆仓库后：
#   bash install.sh [profile]
#
# 脚本幂等，可重复执行；用旧包名 dsh-connect-godagent 安装过的 profile 会被自动迁移到新包名。
# 完成后需重启 DSH（dsh web）生效。
set -euo pipefail

PLUGIN_ID="dsh-connect-godagent"       # loader 条目 id：设置命名空间与用户配置按它关联，保持不变
PKG="@dsh-pro/dsh-connect-godagent"    # npm 包名 = cordis loader 导入的 name
LEGACY_PKG="dsh-connect-godagent"      # 0.2.0 及之前的旧包名
REPO_URL="https://github.com/atorber/dsh-connect-godagent.git"

DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
PROFILE="${1:-${DSH_PROFILE:-web}}"
PROFILE_DIR="$DSH_HOME/profiles/$PROFILE"

if [ ! -f "$PROFILE_DIR/package.json" ]; then
  echo "❌ 找不到 profile: ${PROFILE_DIR}" >&2
  echo "   可用: ls ${DSH_HOME}/profiles/ ；或传参 install.sh <profile名>" >&2
  exit 1
fi
if [ ! -f "$PROFILE_DIR/cordis.patch.yml" ]; then
  echo "❌ ${PROFILE_DIR}/cordis.patch.yml 不存在（不是有效的 DSH profile？）" >&2
  exit 1
fi
command -v pnpm >/dev/null 2>&1 || { echo "❌ 需要 pnpm（npm i -g pnpm）" >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "❌ 需要 node" >&2; exit 1; }

cd "$PROFILE_DIR"

# 1) 包依赖（幂等）：旧包名先迁移，再安装新包名
has_dep() {
  node -e "const p=require('./package.json');process.exit(p.dependencies&&p.dependencies[process.argv[1]]?0:1)" "$1"
}
if has_dep "$LEGACY_PKG"; then
  echo "==> 迁移：移除旧包名依赖 ${LEGACY_PKG}"
  pnpm remove "$LEGACY_PKG"
fi
if has_dep "$PKG"; then
  echo "==> 依赖已存在，跳过安装"
else
  echo "==> pnpm add git+https://（约 1 分钟）"
  pnpm add "git+${REPO_URL}"
fi

# 2) dsh.profile.bundles：旧包名换成新包名（幂等）
node - <<'EOF'
const fs = require("fs");
const PKG = "@dsh-pro/dsh-connect-godagent", LEGACY = "dsh-connect-godagent";
const p = JSON.parse(fs.readFileSync("package.json", "utf8"));
p.dsh = p.dsh || {}; p.dsh.profile = p.dsh.profile || {};
const bundles = (p.dsh.profile.bundles = p.dsh.profile.bundles || []);
let changed = false;
for (let i = bundles.length - 1; i >= 0; i--) {
  if (bundles[i] === LEGACY) { bundles.splice(i, 1); changed = true; }
}
if (!bundles.includes(PKG)) { bundles.push(PKG); changed = true; }
if (changed) {
  fs.writeFileSync("package.json", JSON.stringify(p, null, 2) + "\n");
  console.log("==> bundles 已包含 " + PKG);
} else {
  console.log("==> bundles 已包含 " + PKG + "（无需变更）");
}
EOF

# 3) cordis.patch.yml 挂载条目（幂等）：缺则追加，旧包名则改名
node - <<'EOF'
const fs = require("fs");
const ID = "dsh-connect-godagent", PKG = "@dsh-pro/dsh-connect-godagent";
const file = "cordis.patch.yml";
const text = fs.readFileSync(file, "utf8");
const lines = text.split("\n");
const entry = ["- id: " + ID, "  name: " + JSON.stringify(PKG)];
const idx = lines.findIndex((l) => /^- id: dsh-connect-godagent\s*$/.test(l));
if (idx !== -1) {
  const m = (lines[idx + 1] || "").match(/^(\s*)name:\s*(['"]?)([^'"\s#]+)\2\s*$/);
  if (m && m[3] !== PKG) {
    lines[idx + 1] = m[1] + "name: " + JSON.stringify(PKG);
    fs.writeFileSync(file, lines.join("\n"));
    console.log("==> cordis.patch.yml: " + ID + " 的 name 改为 " + PKG);
  } else {
    console.log("==> cordis.patch.yml 已包含 " + ID);
  }
} else {
  const empty = lines.findIndex((l) => l.trim() === "[]");
  if (empty !== -1) lines.splice(empty, 1, ...entry);
  else {
    if (lines[lines.length - 1].trim() !== "") lines.push("");
    lines.push(...entry);
  }
  fs.writeFileSync(file, lines.join("\n"));
  console.log("==> cordis.patch.yml += " + ID + "（name: " + PKG + "）");
}
EOF

echo ""
echo "✅ 安装完成：${PKG}（条目 id ${PLUGIN_ID}）→ profile ${PROFILE}（${PROFILE_DIR}）"
echo "   重启 DSH（dsh web）后生效；GUI「设置 → God Agent」可配置分组与白名单。"
