const esbuild = require("esbuild");
const watch = process.argv.includes("--watch");

async function main() {
  const ctx = await esbuild.context({
    entryPoints: ["src/extension.ts"],
    bundle: true,
    format: "cjs",
    minify: !watch,
    sourcemap: watch,
    sourcesContent: false,
    platform: "node",
    outfile: "dist/extension.js",
    external: ["vscode"],
    logLevel: "silent",
  });

  if (watch) {
    await ctx.watch();
    console.log("[roseline] watching...");
  } else {
    await ctx.rebuild();
    await ctx.dispose();
    console.log("[roseline] build complete");
  }
}

main().catch(console.error);
