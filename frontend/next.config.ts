import type { NextConfig } from "next";

const isAccountSite = process.env.NEXT_PUBLIC_CLIPROBIN_ACCOUNT_SITE === "1";
const rawBasePath = (
  process.env.NEXT_PUBLIC_BASE_PATH ||
  (isAccountSite ? process.env.NEXT_PUBLIC_CLIPROBIN_ACCOUNT_BASE_PATH : "") ||
  ""
).trim();
const normalizedBasePath = rawBasePath
  ? `/${rawBasePath.replace(/^\/+|\/+$/g, "")}`
  : "";

const nextConfig: NextConfig = {
  output: "export",
  trailingSlash: isAccountSite || Boolean(normalizedBasePath),
  ...(normalizedBasePath ? { basePath: normalizedBasePath } : {}),
  images: {
    unoptimized: true,
  },
  devIndicators: false,
  webpack: (config, { isServer }) => {
    if (!isServer) {
      config.resolve.alias = {
        ...config.resolve.alias,
        sharp$: false,
        "onnxruntime-node$": false,
      };
      config.resolve.fallback = {
        ...config.resolve.fallback,
        fs: false,
        path: false,
        crypto: false,
      };
    }
    return config;
  },
};

export default nextConfig;
