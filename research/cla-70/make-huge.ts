// One-off research script (CLA-70): a synthetic session with the shape of the one in the card:
// 4.8 GB of transcripts, mostly subagent files of up to 1.3 GB, nearly all of it screenshots.
// Usage: tsx make-huge.ts <tree> <projectsDir>
const [tree, projectsDir] = process.argv.slice(2);
async function main(): Promise<void> {
  const { generateScreenshotSession } = await import(`${tree}/packages/server/perf/fixtures.js`);
  const MB = 1_000_000;
  const info = generateScreenshotSession(projectsDir, {
    sessionId: 'aaaaaaaa-4800-4000-8000-000000000048',
    mainBytes: 400 * MB,
    subagentBytes: [1300 * MB, 1300 * MB, 900 * MB, 500 * MB, 400 * MB],
    imageChars: 280_000,
  });
  console.log(`${info.sessionId}: ${info.files.length} files, ${(info.totalBytes / 1e9).toFixed(2)} GB`);
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
