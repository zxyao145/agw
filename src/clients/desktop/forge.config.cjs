const { execFile } = require("node:child_process");
const path = require("node:path");
const packageManifest = require("./package.json");

const productName = "Agw Desktop";
const flavor = process.env.AGW_PACKAGE_FLAVOR === "client" ? "client" : "full";
const arch = process.env.AGW_TARGET_ARCH || process.arch;
const releaseVersion = process.env.AGW_RELEASE_VERSION || packageManifest.version;

module.exports = {
  packagerConfig: {
    name: productName,
    executableName: "agw-desktop",
    appBundleId: "com.agw.desktop",
    appVersion: releaseVersion,
    buildVersion: releaseVersion,
    asar: true,
    // 2026-10-12: Seal assembled macOS bundles with ad-hoc signing for certificate-free builds.
    // 2026-10-12：使用 ad-hoc signing 完成 macOS 应用资源签名，构建无需证书。
    osxSign: {
      identity: "-",
      identityValidation: false,
      continueOnError: false,
      optionsForFile: () => ({ hardenedRuntime: false, timestamp: "none" }),
    },
    icon: path.resolve(__dirname, "assets", "agw-logo"),
    protocols: [
      {
        name: "Agw Desktop OAuth",
        schemes: ["agw-desktop"],
      },
    ],
    extraResource: [
      path.resolve(__dirname, "resources", "renderer"),
      path.resolve(__dirname, "resources", "extension-sdk"),
      path.resolve(__dirname, "resources", "extensions"),
      path.resolve(__dirname, "resources", "package-flavor.json"),
      path.resolve(__dirname, "assets"),
      ...(flavor === "full" ? [path.resolve(__dirname, "resources", "server")] : []),
    ],
    afterCopyExtraResources: [
      (buildPath, _electronVersion, platform, targetArch, done) => {
        if (
          flavor !== "full" ||
          process.platform !== "darwin" ||
          platform !== "darwin" ||
          targetArch !== "arm64"
        ) {
          done();
          return;
        }

        // .NET 10.0.16 shipped this library with mismatched signature timestamps.
        // .NET 10.0.16 的库签名时间戳不一致，需要先移除签名才能重新签名。
        const library = path.join(
          buildPath,
          `${productName}.app`,
          "Contents",
          "Resources",
          "server",
          "libclrgc.dylib",
        );
        execFile("codesign", ["--remove-signature", library], done);
      },
    ],
    // dist/ is a self-contained esbuild bundle, so node_modules stay out of the package.
    // dist/ 是 esbuild 打包的自包含产物，因此 node_modules 不进入安装包。
    ignore: [
      /^\/src($|\/)/,
      /^\/scripts($|\/)/,
      /^\/renderer($|\/)/,
      /^\/test-fixtures($|\/)/,
      /^\/\.scratch($|\/)/,
      /^\/node_modules($|\/)/,
      /\.test\.(ts|js)$/,
    ],
  },
  rebuildConfig: {},
  makers: [
    {
      name: "@electron-forge/maker-squirrel",
      platforms: ["win32"],
      config: {
        name: "agw_desktop",
        version: releaseVersion,
        setupIcon: path.resolve(__dirname, "assets", "agw-logo.ico"),
        loadingGif: path.resolve(__dirname, "assets", "agw-installer.gif"),
        iconUrl:
          "https://raw.githubusercontent.com/zxyao145/agw/main/src/clients/desktop/assets/agw-logo.ico",
        setupExe: `Agw-${releaseVersion}-${flavor}-windows-${arch}-Setup.exe`,
      },
    },
    {
      name: "@electron-forge/maker-dmg",
      platforms: ["darwin"],
      config: {
        name: `Agw-${flavor}-macos-${arch}`,
        icon: path.resolve(__dirname, "assets", "agw-logo.icns"),
        format: "ULFO",
      },
    },
    {
      name: "@electron-forge/maker-deb",
      platforms: ["linux"],
      config: {
        options: {
          bin: "agw-desktop",
          name: "agw-desktop",
          version: releaseVersion,
          productName: "Agw Desktop",
          genericName: "Agent Gateway",
          maintainer: "Agw",
          homepage: "https://github.com/zxyao145/agw",
          icon: path.resolve(__dirname, "assets", "agw-logo.png"),
          categories: ["Development", "Utility"],
          mimeType: ["x-scheme-handler/agw-desktop"],
        },
      },
    },
    ...(flavor === "client"
      ? [
          {
            name: "@electron-forge/maker-zip",
            platforms: ["win32"],
          },
        ]
      : []),
  ],
};
