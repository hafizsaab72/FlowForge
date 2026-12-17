const fs = require("fs");
const path = require("path");
const webpack = require("webpack");
const HtmlWebpackPlugin = require("html-webpack-plugin");
const CopyWebpackPlugin = require("copy-webpack-plugin");
const TerserPlugin = require("terser-webpack-plugin");

const isEnvProduction = process.env.NODE_ENV === "production";

const uiPath = path.resolve(__dirname, "./src/ui");
const sandboxPath = path.resolve(__dirname, "./src/sandbox");
const modelsPath = path.resolve(__dirname, "./src/models");

/**
 * Reads KEY=VALUE pairs from addon/.env and then ../.env (repo root) without overriding
 * variables that are already set in the shell. Only the keys listed in BUILD_ENV are used.
 */
function readDotEnv() {
    const result = {};
    for (const file of [path.resolve(__dirname, ".env"), path.resolve(__dirname, "../.env")]) {
        if (!fs.existsSync(file)) continue;
        for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
            const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
            if (!match || line.trim().startsWith("#")) continue;
            const [, key, raw] = match;
            if (result[key] === undefined) result[key] = raw.replace(/^['"]|['"]$/g, "");
        }
    }
    return result;
}

const dotEnv = readDotEnv();
const envValue = (key, fallback) => process.env[key] ?? dotEnv[key] ?? fallback;

/** Values baked into the panel bundle at build time. Never put secrets here: the bundle is public. */
const BUILD_ENV = {
    __BACKEND_URL__: JSON.stringify(envValue("BACKEND_URL", "http://localhost:8000").replace(/\/+$/, "")),
    __APP_VERSION__: JSON.stringify(require("./package.json").version)
};

const tsRule = (include, configFile) => ({
    test: /\.tsx?$/,
    use: [{ loader: "ts-loader", options: { configFile } }],
    include,
    exclude: /node_modules/
});

module.exports = {
    mode: isEnvProduction ? "production" : "development",
    devtool: isEnvProduction ? false : "source-map",
    entry: {
        index: "./src/ui/index.tsx",
        code: "./src/sandbox/code.ts"
    },
    experiments: {
        outputModule: true
    },
    output: {
        pathinfo: !isEnvProduction,
        path: path.resolve(__dirname, "dist"),
        module: true,
        filename: "[name].js"
    },
    optimization: {
        // The document sandbox (code.js) ships unminified so Adobe's Large Document Support checker can
        // parse it and see that every page is reached through visitPages / the active page. Only the
        // panel UI bundle is minified.
        minimizer: [new TerserPlugin({ exclude: /^code\.js$/ })]
    },
    externalsType: "module",
    externalsPresets: { web: true },
    externals: {
        "add-on-sdk-document-sandbox": "add-on-sdk-document-sandbox",
        "express-document-sdk": "express-document-sdk"
    },
    plugins: [
        new webpack.DefinePlugin(BUILD_ENV),
        new HtmlWebpackPlugin({
            template: "src/index.html",
            scriptLoading: "module",
            excludeChunks: ["code"]
        }),
        new CopyWebpackPlugin({
            patterns: [{ from: "src/*.json", to: "[name][ext]" }]
        })
    ],
    module: {
        rules: [
            tsRule([uiPath, modelsPath], path.resolve(uiPath, "tsconfig.json")),
            tsRule(sandboxPath, path.resolve(sandboxPath, "tsconfig.json")),
            {
                test: /(\.css)$/,
                use: ["style-loader", "css-loader"]
            }
        ]
    },
    resolve: {
        extensions: [".tsx", ".ts", ".js", ".css"]
    }
};
