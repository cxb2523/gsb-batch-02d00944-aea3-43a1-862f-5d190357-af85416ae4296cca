// Bundle + run the audio verification harness.
// Usage: node scripts/audio-verify/run.cjs   (run from the repo root)
const path = require("path");
const {spawn} = require("child_process");
const {pathToFileURL} = require("url");

// scripts/audio-verify -> repo root is two levels up
const dir = __dirname;
const repo = path.resolve(dir, "../..");
const esbuild = require(path.join(repo, "node_modules/esbuild"));
const clientSrc = path.join(repo, "packages/client/src");
const sharedSrc = path.join(repo, "packages/shared/src");
const toTs = p => p.replace(/\.js$/, ".ts");

const alias = {
    name: "alias",
    setup(build) {
        build.onResolve({filter: /^@iioi\/client\//}, args => ({
            path: toTs(path.join(clientSrc, args.path.replace("@iioi/client/", ""))),
        }));
        build.onResolve({filter: /^@iioi\/shared\//}, args => ({
            path: toTs(path.join(sharedSrc, args.path.replace("@iioi/shared/", ""))),
        }));
        build.onResolve({filter: /^\.\/(audio|game)\//}, args =>
            args.importer.endsWith("entry.mjs") ? {path: toTs(path.join(clientSrc, args.path.slice(2)))} : undefined,
        );
    },
};

esbuild
    .build({
        entryPoints: [path.join(dir, "entry.mjs")],
        bundle: true,
        format: "esm",
        platform: "node",
        outfile: path.join(dir, "bundle.mjs"),
        define: {
            "process.env.NODE_ENV": '"development"',
            __SERVER_URL__: '""',
            __CLIENT_VERSION__: '"test"',
            __SERVER_VERSION__: '"test"',
            __BUILD_HASH__: '"test"',
            __BUILD_COMMIT__: '"test"',
            __POKI_GAME_ID__: '""',
            __POKI_BUILD__: "false",
        },
        plugins: [alias],
        logLevel: "warning",
    })
    .then(() => {
        const mocksUrl = pathToFileURL(path.join(dir, "mocks.js")).href;
        const bundleUrl = pathToFileURL(path.join(dir, "bundle.mjs")).href;
        const node = spawn(
            process.execPath,
            [
                "--input-type=module",
                "-e",
                `import(${JSON.stringify(mocksUrl)}).then(() => import(${JSON.stringify(bundleUrl)}))`,
            ],
            {stdio: "inherit"},
        );
        node.on("exit", code => process.exit(code ?? 0));
    })
    .catch(e => {
        console.error(e);
        process.exit(1);
    });
