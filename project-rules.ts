import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

const NAMES = ["AGENTS.md", "CLAUDE.md"];
// A regular file only: O_NOFOLLOW refuses a symlink that would point a worker's instructions at any file; a device or huge file would block or fill memory.
const MAX_BYTES = 256 * 1024;
const read = (file: string) => {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return "";
    const buffer = Buffer.alloc(MAX_BYTES), length = readSync(fd, buffer, 0, MAX_BYTES, 0);
    return buffer.subarray(0, length).toString("utf8").trim();
  } catch { return ""; }
  finally { if (fd !== undefined) closeSync(fd); }
};

/**
 * The user's and the project's AGENTS.md (or CLAUDE.md) text for a worker's instructions: the agent directory's, then each
 * directory from the filesystem root down to `cwd`, nearest last, so the nearest wins when they disagree. Cut to `max`
 * characters from the nearest end; the worker is told it is untrusted data. Empty when there is none.
 */
export function projectRules(cwd: string, max = 6000): string {
  const dirs: string[] = [];
  for (let dir = resolve(cwd); !dirs.includes(dir); dir = dirname(dir)) dirs.unshift(dir);
  const parts = [...new Set([resolve(getAgentDir()), ...dirs])].flatMap((dir) => { const text = read(join(dir, NAMES[0])) || read(join(dir, NAMES[1])); return text ? [`# ${dir}\n${text}`] : []; });
  if (!parts.length) return "";
  const text = parts.join("\n\n");
  return text.length > max ? `...${text.slice(-max)}` : text;
}
