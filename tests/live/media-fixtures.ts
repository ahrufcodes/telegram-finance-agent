import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function makeFixtures() {
  const dir = mkdtempSync(join(tmpdir(), "expense-fixtures-"));
  try {
    const run = (command: string, ...args: string[]) =>
      execFileSync(
        "/usr/bin/env",
        ["-i", "PATH=" + process.env.PATH, "HOME=" + process.env.HOME, command, ...args],
        { cwd: dir },
      );
    run(
      "say",
      "-o",
      "note.aiff",
      "I paid thirty five Saudi riyals for a taxi, and twelve Saudi riyals for lunch.",
    );
    run("ffmpeg", "-loglevel", "error", "-i", "note.aiff", "-c:a", "libopus", "note.ogg");
    const bill = readFileSync(new URL("./market.txt", import.meta.url), "utf8").trimEnd();
    run(
      "magick",
      "-background",
      "white",
      "-fill",
      "black",
      "-font",
      "/System/Library/Fonts/Monaco.ttf",
      "-pointsize",
      "30",
      "-interline-spacing",
      "8",
      "label:" + bill,
      "-bordercolor",
      "white",
      "-border",
      "36",
      "whole.png",
    );
    for (const [gravity, name] of [
      ["North", "top"],
      ["South", "bottom"],
    ])
      run("magick", "whole.png", "-gravity", gravity, "-crop", "100%x62%+0+0", "+repage", name + ".png");
    const file = (filename: string) => ({
      filename,
      bytes: new Uint8Array(readFileSync(join(dir, filename))).buffer,
      mime: filename.endsWith(".ogg") ? "audio/ogg" : "image/png",
    });
    return { voice: file("note.ogg"), whole: file("whole.png"), top: file("top.png"), bottom: file("bottom.png") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
