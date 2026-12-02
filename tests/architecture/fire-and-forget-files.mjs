import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
export function sourceFiles(path) {
 if (!existsSync(path)) return [];
 if (statSync(path).isFile()) return path.endsWith(".mjs") ? [path] : [];
 return readdirSync(path, {withFileTypes:true}).flatMap(entry => sourceFiles(join(path, entry.name)));
}
