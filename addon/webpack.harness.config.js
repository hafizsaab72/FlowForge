/**
 * QA harness build: renders the panel UI in a normal browser with a mocked Adobe Express SDK.
 * Output goes to dist-harness/ (never to dist/), so the harness never ships in dist.zip.
 *
 *   npm run harness   -> builds and serves http://localhost:5250 (?theme=dark to start dark)
 */
const fs = require("fs");
const path = require("path");
const webpack = require("webpack");
const HtmlWebpackPlugin = require("html-webpack-plugin");
const base = require("./webpack.config.js");

const uiPath = path.resolve(__dirname, "./src/ui");
const modelsPath = path.resolve(__dirname, "./src/models");
const harnessPath = path.resolve(__dirname, "./harness");

const SDK_URL = /^https:\/\/new\.express\.adobe\.com\/static\/add-on-sdk\/sdk\.js$/;

// The real index.html loads a console override that only exists inside `ccweb-add-on-scripts` builds.
const htmlTemplate = fs
    .readFileSync(path.resolve(__dirname, "src/index.html"), "utf8")
    .replace(/\s*<script[^>]*add-on-console-override\.js[^>]*><\/script>/, "");

module.exports = {
    ...base,
    mode: "development",
    devtool: "source-map",
    entry: { index: "./src/ui/index.tsx" },
    output: { ...base.output, path: path.resolve(__dirname, "dist-harness"), clean: true },
    // The web preset marks every https:// import as external, and externals look at the original
    // request (before NormalModuleReplacementPlugin runs), so it must be off for the SDK swap to apply.
    externalsPresets: { web: false },
    plugins: [
        // Swap the Express UI SDK import for the in-browser mock before externals are resolved.
        new webpack.NormalModuleReplacementPlugin(SDK_URL, path.resolve(harnessPath, "mockSdk.ts")),
        ...base.plugins.filter(p => p instanceof webpack.DefinePlugin),
        new HtmlWebpackPlugin({ templateContent: htmlTemplate, scriptLoading: "module" })
    ],
    module: {
        rules: [
            {
                test: /\.tsx?$/,
                use: [{ loader: "ts-loader", options: { configFile: path.resolve(harnessPath, "tsconfig.json") } }],
                include: [uiPath, modelsPath, harnessPath],
                exclude: /node_modules/
            },
            { test: /(\.css)$/, use: ["style-loader", "css-loader"] }
        ]
    }
};
