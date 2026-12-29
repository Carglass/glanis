import react from "@vitejs/plugin-react";
import { defineConfig, lazyPlugins } from "vite-plus";

export default defineConfig({
  plugins: lazyPlugins(() => [react()]),
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: "react-vendor", test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 30 },
            { name: "effect-vendor", test: /[\\/]node_modules[\\/]effect[\\/]/, priority: 20 },
            {
              name: "query-vendor",
              test: /[\\/]node_modules[\\/]@tanstack[\\/](react-query|query-core)[\\/]/,
              priority: 15,
            },
            {
              name: "router-vendor",
              test: /[\\/]node_modules[\\/]@tanstack[\\/](react-router|router-core|history|store)[\\/]/,
              priority: 12,
            },
            {
              name: "table-vendor",
              test: /[\\/]node_modules[\\/]@tanstack[\\/](react-table|table-core|react-virtual|virtual-core)[\\/]/,
              priority: 10,
            },
          ],
        },
      },
    },
  },
  server: {
    port: 5173,
    // Same-origin API in development: the browser talks to Vite, which forwards `/v1` to the node,
    // so the session cookie is first-party (`SameSite=Strict`) and no CORS is involved. The `Host`
    // header is kept (no `changeOrigin`): a development node accepts a state-changing request whose
    // `Origin` matches it, which is how its CSRF check recognises the proxied app.
    proxy: { "/v1": { target: process.env.GLANIS_NODE_URL ?? "http://localhost:4000", changeOrigin: false } },
  },
});
