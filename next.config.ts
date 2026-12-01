import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // linkedom has an optional "canvas" dependency that confuses the bundler;
  // loading it as a normal Node package avoids build warnings.
  serverExternalPackages: ["linkedom"],
};

export default nextConfig;
