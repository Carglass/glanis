/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** The node's origin when it is not the page's own (it then needs `GLANIS_WEB_ORIGINS`). */
  readonly VITE_GLANIS_NODE_URL?: string;
  /** Seconds without activity before the workspace locks (default 600, capped below the server's idle timeout). */
  readonly VITE_GLANIS_IDLE_LOCK_SECONDS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
