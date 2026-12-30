import { readdirSync, statSync, existsSync } from "fs";
import { join } from "path";
import { setImmediate as yieldToEventLoop } from "timers/promises";
import { PROJECTS_DIR } from "./config.js";
import { indexFile } from "./indexer.js";
const FILES_PER_YIELD = 200;
function findJsonlFiles(dir) {
    const results = [];
    if (!existsSync(dir))
        return results;
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
            results.push(...findJsonlFiles(full));
        }
        else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
            results.push(full);
        }
    }
    return results;
}
export async function backfill({ db, options, }) {
    const { log, limit } = options;
    const projectsDir = options.projectsDir ?? PROJECTS_DIR;
    let dirs;
    if (options.project) {
        dirs = [join(projectsDir, options.project)];
    }
    else {
        if (!existsSync(projectsDir)) {
            log(`projects dir not found: ${projectsDir}`);
            return { filesProcessed: 0, chunksAdded: 0, durationMs: 0, errors: 0 };
        }
        dirs = readdirSync(projectsDir, { withFileTypes: true })
            .filter((e) => e.isDirectory())
            .map((e) => join(projectsDir, e.name));
    }
    const allFiles = [];
    for (const dir of dirs) {
        allFiles.push(...findJsonlFiles(dir));
    }
    const files = limit !== undefined ? allFiles.slice(0, limit) : allFiles;
    log(`backfill: found ${allFiles.length} files, processing ${files.length}`);
    const start = Date.now();
    let chunksAdded = 0;
    let errors = 0;
    const selectFile = db.prepare("SELECT byte_offset, mtime FROM files WHERE path = ?");
    for (let i = 0; i < files.length; i++) {
        // A long run of unchanged files never awaits, and a blocked /health makes
        // ensure-daemon.sh start a second daemon.
        if (i % FILES_PER_YIELD === 0)
            await yieldToEventLoop();
        const path = files[i];
        try {
            const stat = statSync(path);
            const existing = selectFile.get(path);
            if (existing &&
                existing.byte_offset >= stat.size &&
                existing.mtime === Math.floor(stat.mtimeMs)) {
                continue;
            }
            const result = await indexFile({ db, path });
            chunksAdded += result.chunksAdded;
            if ((i + 1) % 50 === 0) {
                log(`backfill progress: ${i + 1}/${files.length}, chunks so far: ${chunksAdded}`);
            }
        }
        catch (err) {
            errors++;
            log(`backfill error ${path}: ${String(err)}`);
        }
    }
    const durationMs = Date.now() - start;
    log(`backfill complete: ${files.length} files, ${chunksAdded} chunks, ${errors} errors, ${durationMs}ms`);
    return { filesProcessed: files.length, chunksAdded, durationMs, errors };
}
