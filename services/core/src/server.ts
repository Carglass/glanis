import { GlanisCoreNode } from './core.js';
import { createCoreHttpServer } from './http.js';

const PORT = Number(process.env.PORT ?? 4000);
const node = new GlanisCoreNode();
const server = createCoreHttpServer(node);

server.listen(PORT, () => {
  const info = node.getNodeInfo();
  console.log(`Glanis Medical Data Core (${info.nodeId}) listening on http://localhost:${PORT}`);
  console.log(
    `Hosted organizations: ${info.organizations.map((o) => `${o.name} [${o.id}]`).join(', ')}`,
  );
});
