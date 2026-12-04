import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

const NAMES = ["AGENTS.md", "CLAUDE.md"];
// A regular file only: O_NOFOLLOW refuses a symlink that would point a worker's instructions at any file; a device or huge file would block or fill memory.
const MAX_BYTES = 256 * 1024;
const read = (file: string) => {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const info = fstatSync(fd);
    if (!info.isFile()) return "";
    const target = Math.min(info.size > 0 ? info.size : MAX_BYTES, MAX_BYTES);
    const buffer = Buffer.allocUnsafe(target);
    let offset = 0;
    while (offset < target) {
      const n = readSync(fd, buffer, offset, target - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return buffer.subarray(0, offset).toString("utf8").trim();
  } catch { return ""; }
  finally { if (fd !== undefined) closeSync(fd); }
};

function sliceTailSafe(text: string, max: number) {
  if (text.length <= max) return text;
  let start = text.length - max;
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start++;
  return `...${text.slice(start)}`;
}

function sliceHeadSafe(text: string, max: number) {
  if (text.length <= max) return text;
  let end = max;
  const prev = text.charCodeAt(end - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) end--;
  return `${text.slice(0, end)}...`;
}

/**
 * The user's and the project's AGENTS.md (or CLAUDE.md) text for a worker's instructions: the agent directory's, then each
 * directory from the filesystem root down to `cwd`, nearest last, so the nearest wins when they disagree. Global rules
 * keep a dedicated share of `max` so a large repository file never crowds them out; empty when there is none.
 */
export function projectRules(cwd: string, max = 6000): string {
  const agentDir = resolve(getAgentDir());
  const dirs: string[] = [];
  for (let dir = resolve(cwd); !dirs.includes(dir); dir = dirname(dir)) dirs.unshift(dir);
  const globalText = read(join(agentDir, NAMES[0])) || read(join(agentDir, NAMES[1]));
  const globalPart = globalText ? `# ${agentDir}\n${globalText}` : "";
  const localParts = dirs
    .filter((dir) => dir !== agentDir)
    .flatMap((dir) => { const text = read(join(dir, NAMES[0])) || read(join(dir, NAMES[1])); return text ? [`# ${dir}\n${text}`] : []; });
  const localText = localParts.join("\n\n");
  if (!globalPart && !localText) return "";
  if (!globalPart) return sliceTailSafe(localText, max);
  if (!localText) return sliceHeadSafe(globalPart, max);
  const combined = `${globalPart}\n\n${localText}`;
  if (combined.length <= max) return combined;
  if (max < 500) return sliceTailSafe(combined, max);
  const globalBudget = Math.min(globalPart.length, Math.max(Math.floor(max / 3), max - localText.length - 2));
  const keptGlobal = sliceHeadSafe(globalPart, globalBudget);
  const localBudget = Math.max(0, max - keptGlobal.length - 2);
  if (localBudget === 0) return keptGlobal;
  return `${keptGlobal}\n\n${sliceTailSafe(localText, localBudget)}`;
}
