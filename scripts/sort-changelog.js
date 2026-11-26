// /scripts/sort-changelog.js

const fs = require("fs");
const path = require("path");

// --- 配置区 ---
// 定义顺序 (请确保这里的标题与 .versionrc.json 中的 section 完全一致)
const SECTION_ORDER = [
  "### ✨ 新增功能",
  "### 🚀 功能优化",
  "### 🎨 样式",
  "### 🐛 Bug 修复",
  "### ⚡ 性能提升",
  "### 📝 文档",
  "### ⏪ 回滚",
];
const CHANGELOG_PATH = path.resolve(__dirname, "..", "changelog.md");
// 匹配版本标题行，例如：## [2.7.0](...) (2026-08-29) 或 ### [2.7.1-beta.2](...) (2026-09-09)
const VERSION_HEADER_REGEX = /^(##+)\s+\[([0-9]+\.[0-9]+\.[0-9]+(?:-[^\]\s]+)?)\](.*)$/gm;
// --- 配置区结束 ---

/**
 * 解析单个版本区块内的各分类小节（如 ### ✨ 新增功能），并合并进目标 sectionMap
 */
function collectSections(blockContent, sectionMap) {
  const sectionTitles = blockContent.match(/^### .*$/gm) || [];
  let searchFrom = 0;

  sectionTitles.forEach((rawTitle, index) => {
    const startIdx = blockContent.indexOf(rawTitle, searchFrom);
    const nextTitle = sectionTitles[index + 1];
    const endIdx = nextTitle ? blockContent.indexOf(nextTitle, startIdx + rawTitle.length) : undefined;
    const rawBody = blockContent.substring(startIdx + rawTitle.length, endIdx).trim();
    searchFrom = startIdx + rawTitle.length;

    if (!rawBody) return;

    const normalizedTitle = rawTitle.trim();
    const bullets = rawBody.split(/\r?\n(?=\* )/).map((item) => item.trim()).filter(Boolean);
    const existing = sectionMap.get(normalizedTitle) || [];

    for (const bullet of bullets) {
      if (!existing.includes(bullet)) {
        existing.push(bullet);
      }
    }
    sectionMap.set(normalizedTitle, existing);
  });
}

/**
 * 将 sectionMap 按 SECTION_ORDER 重新拼接，保留未在列表中定义的分类小节
 */
function renderSections(sectionMap) {
  let result = "";
  const renderedTitles = new Set();

  for (const title of SECTION_ORDER) {
    if (sectionMap.has(title)) {
      result += `${title}\n\n${sectionMap.get(title).join("\n")}\n\n`;
      renderedTitles.add(title);
    }
  }

  for (const [title, items] of sectionMap.entries()) {
    if (!renderedTitles.has(title) && items.length > 0) {
      result += `${title}\n\n${items.join("\n")}\n\n`;
    }
  }

  return result.trim();
}

/**
 * 从版本标题的 compare 链接中提取对比起始 Tag（如 v2.7.0）
 */
function extractCompareBaseTag(versionHeaderLine) {
  const match = versionHeaderLine.match(/\/compare\/([^\s)]+?)\.\.\.([^\s)]+)/);
  return match ? match[1] : null;
}

/**
 * 将版本标题中 compare 链接的起始 Tag 替换为最早合并的预发布版本起点
 */
function rewriteCompareBaseTag(versionHeaderLine, newBaseTag) {
  if (!newBaseTag) return versionHeaderLine;
  return versionHeaderLine.replace(/(\/compare\/)([^\s)]+?)(\.\.\.[^\s)]+)/, `$1${newBaseTag}$3`);
}

/**
 * 处理 changelog 文本：
 * 1. 若最新版本为正式版（不含预发布后缀），自动将紧随其后的同基版本预发布区块（如 2.7.1-beta.*）合并进该正式版并更新 compare 范围；
 * 2. 对最新版本（或合并后版本）的小节按 SECTION_ORDER 排序。
 */
function processChangelog(changelogContent, options = {}) {
  const hasCRLF = changelogContent.includes("\r\n");
  const normalizedContent = hasCRLF ? changelogContent.replace(/\r\n/g, "\n") : changelogContent;

  const matches = [...normalizedContent.matchAll(new RegExp(VERSION_HEADER_REGEX.source, "gm"))];
  if (matches.length === 0) {
    return { content: changelogContent, changed: false, mergedVersions: [] };
  }

  const firstMatch = matches[0];
  const headerContent = normalizedContent.substring(0, firstMatch.index);

  // 将所有版本区块拆分为 { headerLine, version, body }
  const blocks = matches.map((m, idx) => {
    const start = m.index + m[0].length;
    const end = idx + 1 < matches.length ? matches[idx + 1].index : normalizedContent.length;
    return {
      headerLine: m[0],
      version: m[2],
      body: normalizedContent.substring(start, end),
    };
  });

  const latestBlock = blocks[0];
  const targetBaseVersion = options.targetVersion && !options.targetVersion.includes("-") ? options.targetVersion : latestBlock.version;
  const isLatestStable = !latestBlock.version.includes("-") && latestBlock.version === targetBaseVersion;

  const sectionMap = new Map();
  collectSections(latestBlock.body, sectionMap);

  const mergedVersions = [];
  let mergeUntilIndex = 1;
  let earliestCompareBaseTag = null;

  // 仅当顶部是无后缀正式版时，向下吸收紧邻的同基版本预发布区块（如 2.7.1-beta.2、2.7.1-beta.1）
  if (isLatestStable) {
    const prereleasePrefix = `${latestBlock.version}-`;
    while (mergeUntilIndex < blocks.length && blocks[mergeUntilIndex].version.startsWith(prereleasePrefix)) {
      const preBlock = blocks[mergeUntilIndex];
      collectSections(preBlock.body, sectionMap);
      mergedVersions.push(preBlock.version);
      const candidateBaseTag = extractCompareBaseTag(preBlock.headerLine);
      if (candidateBaseTag) {
        earliestCompareBaseTag = candidateBaseTag;
      }
      mergeUntilIndex++;
    }
  }

  const finalHeaderLine = mergedVersions.length > 0 ? rewriteCompareBaseTag(latestBlock.headerLine, earliestCompareBaseTag) : latestBlock.headerLine;
  const sortedSectionsContent = renderSections(sectionMap);
  const historicalContent = blocks
    .slice(mergeUntilIndex)
    .map((b) => `${b.headerLine}${b.body}`)
    .join("")
    .trim();

  const parts = [headerContent.trim(), finalHeaderLine];
  if (sortedSectionsContent) parts.push(sortedSectionsContent);
  if (historicalContent) parts.push(historicalContent);

  const rawFinalContent = `${parts.filter(Boolean).join("\n\n")}\n`;
  const finalContent = hasCRLF ? rawFinalContent.replace(/\n/g, "\r\n") : rawFinalContent;
  return {
    content: finalContent,
    changed: finalContent !== changelogContent,
    mergedVersions,
  };
}

/**
 * 读取、合并预发布区块并排序指定路径的 changelog.md
 */
function mergeAndSortChangelog(options = {}) {
  const changelogPath = options.changelogPath || CHANGELOG_PATH;
  const changelogContent = fs.readFileSync(changelogPath, "utf-8");
  const result = processChangelog(changelogContent, options);
  if (result.mergedVersions.length > 0) {
    console.log(`🔀 已将预发布版本 (${result.mergedVersions.join(", ")}) 的变更条目合并至正式版。`);
  }
  if (result.changed) {
    fs.writeFileSync(changelogPath, result.content, "utf-8");
  }
  return result;
}

if (require.main === module) {
  console.log("🧐 开始对 changelog.md 进行整理与排序...");
  try {
    const res = mergeAndSortChangelog();
    if (res.mergedVersions.length === 0 && !res.changed) {
      console.log("ℹ️ 无需调整，跳过写入。");
    } else {
      console.log("✅ Changelog 整理与排序完成！");
    }
  } catch (error) {
    console.error("❌ 整理失败:", error);
    process.exit(1);
  }
}

module.exports = {
  SECTION_ORDER,
  processChangelog,
  mergeAndSortChangelog,
};
