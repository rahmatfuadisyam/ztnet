import type { NextApiRequest, NextApiResponse } from "next";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
	authenticateMcpRequest,
	createMcpServer,
	type McpAuthContext,
} from "~/server/mcp/server";
import rateLimit, { RATE_LIMIT_CONFIG } from "~/utils/rateLimit";

const limiter = rateLimit({ interval: RATE_LIMIT_CONFIG.API_WINDOW_MS });

export const config = { api: { bodyParser: false } };

export default async function mcpHandler(req: NextApiRequest, res: NextApiResponse) {
	if (req.method !== "POST") {
		res.setHeader("Allow", "POST");
		return res.status(405).json({ error: "Method Not Allowed" });
	}
	try {
		await limiter.check(req, res, RATE_LIMIT_CONFIG.API_MAX_REQUESTS, "MCP_API");
	} catch {
		return res.status(429).json({ error: "Rate limit exceeded" });
	}

	let auth: McpAuthContext;
	try {
		const header = req.headers["x-ztnet-auth"];
		auth = await authenticateMcpRequest(Array.isArray(header) ? header[0] : header);
	} catch {
		return res.status(401).json({ error: "Unauthorized" });
	}

	const server = createMcpServer(auth);
	const transport = new StreamableHTTPServerTransport({
		// Each request creates a fresh authenticated server, so keep this endpoint stateless.
		sessionIdGenerator: undefined,
	});
	try {
		await server.connect(transport);
		await transport.handleRequest(req, res);
		res.on("close", () => {
			void transport.close();
			void server.close();
		});
	} catch {
		if (!res.headersSent) {
			res.status(500).json({ error: "MCP request failed" });
		}
		await transport.close();
		await server.close();
	}
}
