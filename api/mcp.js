import { handleMcpHttp } from "../mcp/http.js";

// Read-only, so unlike the other routes it isn't blocked on preview
// deployments: every query it makes is a READ ONLY transaction anyway.
export default async function handler(req, res) {
  try {
    await handleMcpHttp(req, res);
  } catch (error) {
    console.error("MCP error:", error && error.message ? error.message : error);
    if (!res.headersSent) {
      res.status(500).json({ ok: false, error: "database_error", message: "Internal server error" });
    }
  }
}
