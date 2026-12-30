import { Role } from "@prisma/client";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { prisma } from "~/server/db";
import { globalSiteVersion } from "~/utils/global";
import { AuthorizationType } from "~/types/apiTypes";
import { decryptAndVerifyToken } from "~/utils/encryption";
import { checkUserOrganizationRole } from "~/utils/role";
import {
	serializeMemberRow,
	preferredMemberName,
} from "~/server/api/services/memberService";
import * as ztController from "~/utils/ztApi";
import { getFlowRule, setFlowRule } from "~/server/api/services/flowRuleService";
import {
	authorizeAndConfigureMember,
	deauthorizeNetworkMember,
	getNetworkMember,
	updateNetworkMember,
} from "~/server/api/services/memberMcpService";
import { networkProvisioningFactory } from "~/server/api/services/networkService";
import {
	getMemberNotes,
	getMemberStatusEventsForNetwork,
	getNetworkDns,
	getNetworkMetadata,
	getNetworkIpAssignment,
	getNetworkRoutes,
	setMemberNotes,
	setNetworkDns,
	setNetworkMetadata,
	setNetworkIpAssignment,
	setNetworkRoutes,
} from "~/server/api/services/mcpNetworkService";

export type McpAuthContext = { userId: string; email: string; isAdmin: boolean };

const result = (value: unknown) => ({
	content: [{ type: "text" as const, text: JSON.stringify(value) }],
});
const failure = (message: string) => ({
	content: [{ type: "text" as const, text: message }],
	isError: true,
});
const contextFor = (auth: McpAuthContext) => ({
	prisma,
	session: { user: { id: auth.userId } },
});

export async function authenticateMcpRequest(apiKey?: string): Promise<McpAuthContext> {
	if (!apiKey) throw new Error("API key is required in the x-ztnet-auth header");
	const token = await decryptAndVerifyToken({
		apiKey,
		apiAuthorizationType: AuthorizationType.PERSONAL,
	});
	const user = await prisma.user.findUnique({
		where: { id: token.userId },
		select: { role: true, email: true },
	});
	if (!user) throw new Error("Unauthorized");
	return { userId: token.userId, email: user.email, isAdmin: user.role === "ADMIN" };
}

export function createMcpServer(auth: McpAuthContext) {
	const server = new McpServer({ name: "ztnet", version: globalSiteVersion });

	server.registerTool(
		"list_networks",
		{
			description: "List the authenticated user's personal ZeroTier networks.",
		},
		async () => {
			try {
				const networks = await prisma.network.findMany({
					where: { authorId: auth.userId, organizationId: null },
					select: { nwid: true, description: true, authorId: true },
				});
				return result(networks);
			} catch (error) {
				return failure(
					error instanceof Error ? error.message : "Unable to list networks",
				);
			}
		},
	);

	server.registerTool(
		"create_network",
		{
			description:
				"Create a personal network on the local ZeroTier controller. Personal network availability and user-group limits are enforced.",
			inputSchema: { name: z.string().trim().min(1).max(255).optional() },
		},
		async ({ name }) => {
			try {
				const network = await networkProvisioningFactory({
					ctx: { prisma, session: { user: { id: auth.userId, email: auth.email } } },
					input: { central: false, name },
				});
				return result({ networkId: network.nwid, name: network.name });
			} catch {
				return failure(
					"Unable to create personal network. Check permissions and network limits.",
				);
			}
		},
	);

	server.registerTool(
		"get_network",
		{
			description: "Get an accessible personal network and its current member count.",
			inputSchema: { networkId: z.string().describe("ZeroTier network ID") },
		},
		async ({ networkId }) => {
			try {
				const network = await prisma.network.findFirst({
					where: { nwid: networkId, authorId: auth.userId, organizationId: null },
					select: { nwid: true, description: true, authorId: true },
				});
				if (!network) return failure("Network not found or access denied.");
				const details = await ztController.local_network_and_membercount(
					// @ts-expect-error The API helper accepts this minimal authenticated context.
					contextFor(auth),
					networkId,
				);
				return result({
					...network,
					...details.network,
					memberCount: details.memberCount,
				});
			} catch (error) {
				return failure(error instanceof Error ? error.message : "Unable to get network");
			}
		},
	);

	server.registerTool(
		"list_network_members",
		{
			description: "List members of an accessible personal ZeroTier network.",
			inputSchema: { networkId: z.string().describe("ZeroTier network ID") },
		},
		async ({ networkId }) => {
			try {
				const owned = await prisma.network.findFirst({
					where: { nwid: networkId, authorId: auth.userId, organizationId: null },
					select: { nwid: true },
				});
				if (!owned) return failure("Network not found or access denied.");
				const data = await ztController.local_network_and_members(
					// @ts-expect-error The API helper accepts this minimal authenticated context.
					contextFor(auth),
					networkId,
				);
				const members = await Promise.all(
					data.members.map(async (member) => {
						const dbMember = await prisma.network_members.findUnique({
							where: { id_nwid: { nwid: member.nwid, id: member.id } },
						});
						return {
							...serializeMemberRow(dbMember),
							...member,
							name: preferredMemberName(dbMember?.name, member.name),
						};
					}),
				);
				return result(members);
			} catch (error) {
				return failure(error instanceof Error ? error.message : "Unable to list members");
			}
		},
	);

	server.registerTool(
		"list_organizations",
		{
			description: "List organizations the authenticated user belongs to.",
		},
		async () => {
			try {
				const organizations = await prisma.organization.findMany({
					where: { users: { some: { id: auth.userId } } },
					select: {
						id: true,
						orgName: true,
						ownerId: true,
						description: true,
						createdAt: true,
					},
				});
				return result(organizations);
			} catch (error) {
				return failure(
					error instanceof Error ? error.message : "Unable to list organizations",
				);
			}
		},
	);

	server.registerTool(
		"list_organization_networks",
		{
			description: "List networks in an organization the user can read.",
			inputSchema: { organizationId: z.string().describe("Organization ID") },
		},
		async ({ organizationId }) => {
			try {
				await checkUserOrganizationRole({
					ctx: contextFor(auth),
					organizationId,
					minimumRequiredRole: Role.READ_ONLY,
				});
				const networks = await prisma.network.findMany({
					where: { organizationId },
					select: { nwid: true, description: true, organizationId: true },
				});
				return result(networks);
			} catch (error) {
				return failure(
					error instanceof Error ? error.message : "Unable to list organization networks",
				);
			}
		},
	);

	server.registerTool(
		"get_flow_rules",
		{
			description: "Get the current Flow Rules for an accessible ZeroTier network.",
			inputSchema: { networkId: z.string().describe("ZeroTier network ID") },
		},
		async ({ networkId }) => {
			try {
				const flowRule = await getFlowRule(
					{
						prisma,
						session: { user: { id: auth.userId, email: auth.email } },
					},
					networkId,
				);
				return result({ networkId, flowRule });
			} catch (error) {
				return failure(
					error instanceof Error ? error.message : "Unable to get flow rules",
				);
			}
		},
	);

	server.registerTool(
		"set_flow_rules",
		{
			description:
				"Replace Flow Rules on an accessible ZeroTier network. The rules are compiled and access-checked before they are applied.",
			inputSchema: {
				networkId: z.string().describe("ZeroTier network ID"),
				flowRule: z.string().min(1).describe("Complete ZeroTier Flow Rules source"),
			},
		},
		async ({ networkId, flowRule }) => {
			try {
				return result(
					await setFlowRule(
						{
							prisma,
							session: { user: { id: auth.userId, email: auth.email } },
						},
						{ networkId, flowRule },
					),
				);
			} catch (error) {
				return failure(
					error instanceof Error ? error.message : "Unable to set flow rules",
				);
			}
		},
	);

	server.registerTool(
		"authorize_network_member",
		{
			description:
				"Authorize a ZeroTier network member, assign optional IP addresses, and set its display name.",
			inputSchema: {
				networkId: z.string().describe("ZeroTier network ID"),
				memberId: z
					.string()
					.regex(/^[0-9a-fA-F]{10,16}$/)
					.describe("ZeroTier member node ID"),
				name: z.string().trim().min(1).max(255).describe("Display name for the member"),
				ipAssignments: z
					.array(z.string())
					.optional()
					.describe("Optional IP addresses assigned to the member"),
			},
		},
		async ({ networkId, memberId, name, ipAssignments }) => {
			try {
				return result(
					await authorizeAndConfigureMember(
						{ prisma, session: { user: { id: auth.userId, email: auth.email } } },
						{ networkId, memberId, name, ipAssignments },
					),
				);
			} catch (error) {
				return failure(
					error instanceof Error ? error.message : "Unable to authorize network member",
				);
			}
		},
	);

	server.registerTool(
		"get_network_member",
		{
			description: "Get details for an accessible ZeroTier network member.",
			inputSchema: {
				networkId: z.string().describe("ZeroTier network ID"),
				memberId: z
					.string()
					.regex(/^[0-9a-fA-F]{10,16}$/)
					.describe("ZeroTier member node ID"),
			},
		},
		async ({ networkId, memberId }) => {
			try {
				return result(
					await getNetworkMember(
						{ prisma, session: { user: { id: auth.userId, email: auth.email } } },
						{ networkId, memberId },
					),
				);
			} catch (error) {
				return failure(
					error instanceof Error ? error.message : "Unable to get network member",
				);
			}
		},
	);

	server.registerTool(
		"update_network_member",
		{
			description:
				"Update a member's name, assigned IP addresses, or automatic IP assignment setting.",
			inputSchema: {
				networkId: z.string().describe("ZeroTier network ID"),
				memberId: z
					.string()
					.regex(/^[0-9a-fA-F]{10,16}$/)
					.describe("ZeroTier member node ID"),
				name: z.string().trim().min(1).max(255).optional().describe("New display name"),
				ipAssignments: z
					.array(z.string())
					.optional()
					.describe("Replacement list of assigned IP addresses"),
				noAutoAssignIps: z
					.boolean()
					.optional()
					.describe("Disable automatic IP assignment"),
			},
		},
		async ({ networkId, memberId, name, ipAssignments, noAutoAssignIps }) => {
			try {
				if (
					name === undefined &&
					ipAssignments === undefined &&
					noAutoAssignIps === undefined
				) {
					return failure("Provide at least one member property to update.");
				}
				return result(
					await updateNetworkMember(
						{ prisma, session: { user: { id: auth.userId, email: auth.email } } },
						{ networkId, memberId, name, ipAssignments, noAutoAssignIps },
					),
				);
			} catch (error) {
				return failure(
					error instanceof Error ? error.message : "Unable to update network member",
				);
			}
		},
	);

	server.registerTool(
		"deauthorize_network_member",
		{
			description: "Immediately revoke a member's access to a ZeroTier network.",
			inputSchema: {
				networkId: z.string().describe("ZeroTier network ID"),
				memberId: z
					.string()
					.regex(/^[0-9a-fA-F]{10,16}$/)
					.describe("ZeroTier member node ID"),
			},
		},
		async ({ networkId, memberId }) => {
			try {
				return result(
					await deauthorizeNetworkMember(
						{ prisma, session: { user: { id: auth.userId, email: auth.email } } },
						{ networkId, memberId },
					),
				);
			} catch (error) {
				return failure(
					error instanceof Error ? error.message : "Unable to deauthorize network member",
				);
			}
		},
	);

	server.registerTool(
		"get_network_metadata",
		{
			description:
				"Read the name, description, privacy, MTU and multicast settings of a network.",
			inputSchema: { networkId: z.string().describe("ZeroTier network ID") },
		},
		async ({ networkId }) => {
			try {
				return result(
					await getNetworkMetadata(
						{ prisma, session: { user: { id: auth.userId, email: auth.email } } },
						networkId,
					),
				);
			} catch (error) {
				return failure(
					error instanceof Error ? error.message : "Unable to read network metadata",
				);
			}
		},
	);

	server.registerTool(
		"set_network_metadata",
		{
			description:
				"Update selected network metadata settings. Setting private to false makes the network public and authorizes joining nodes automatically.",
			inputSchema: {
				networkId: z.string().describe("ZeroTier network ID"),
				name: z.string().trim().min(1).max(255).optional(),
				description: z.string().max(4000).optional(),
				private: z.boolean().optional(),
				mtu: z.number().int().min(1280).max(10000).optional(),
				multicastLimit: z.number().int().min(0).optional(),
				enableBroadcast: z.boolean().optional(),
			},
		},
		async (input) => {
			try {
				return result(
					await setNetworkMetadata(
						{ prisma, session: { user: { id: auth.userId, email: auth.email } } },
						input,
					),
				);
			} catch (error) {
				return failure(
					error instanceof Error ? error.message : "Unable to update network metadata",
				);
			}
		},
	);

	server.registerTool(
		"get_network_routes",
		{
			description: "Read managed routes for an accessible ZeroTier network.",
			inputSchema: { networkId: z.string().describe("ZeroTier network ID") },
		},
		async ({ networkId }) => {
			try {
				return result(
					await getNetworkRoutes(
						{ prisma, session: { user: { id: auth.userId, email: auth.email } } },
						networkId,
					),
				);
			} catch (error) {
				return failure(
					error instanceof Error ? error.message : "Unable to get network routes",
				);
			}
		},
	);

	server.registerTool(
		"set_network_routes",
		{
			description: "Replace managed routes on an accessible network.",
			inputSchema: {
				networkId: z.string().describe("ZeroTier network ID"),
				routes: z.array(
					z.object({ target: z.string(), via: z.string().nullable().optional() }),
				),
			},
		},
		async ({ networkId, routes }) => {
			try {
				return result(
					await setNetworkRoutes(
						{ prisma, session: { user: { id: auth.userId, email: auth.email } } },
						{ networkId, routes },
					),
				);
			} catch (error) {
				return failure(
					error instanceof Error ? error.message : "Unable to set network routes",
				);
			}
		},
	);

	server.registerTool(
		"get_network_dns",
		{
			description: "Read DNS configuration for an accessible ZeroTier network.",
			inputSchema: { networkId: z.string().describe("ZeroTier network ID") },
		},
		async ({ networkId }) => {
			try {
				return result(
					await getNetworkDns(
						{ prisma, session: { user: { id: auth.userId, email: auth.email } } },
						networkId,
					),
				);
			} catch (error) {
				return failure(
					error instanceof Error ? error.message : "Unable to get network DNS",
				);
			}
		},
	);

	server.registerTool(
		"set_network_dns",
		{
			description: "Set or clear DNS configuration on an accessible network.",
			inputSchema: {
				networkId: z.string().describe("ZeroTier network ID"),
				domain: z.string().optional(),
				servers: z.array(z.string()).optional(),
				clear: z.boolean().optional(),
			},
		},
		async ({ networkId, domain, servers, clear }) => {
			try {
				return result(
					await setNetworkDns(
						{ prisma, session: { user: { id: auth.userId, email: auth.email } } },
						{ networkId, domain, servers, clear },
					),
				);
			} catch (error) {
				return failure(
					error instanceof Error ? error.message : "Unable to set network DNS",
				);
			}
		},
	);

	server.registerTool(
		"get_network_ip_assignment",
		{
			description: "Read IP assignment modes and pools for an accessible network.",
			inputSchema: { networkId: z.string().describe("ZeroTier network ID") },
		},
		async ({ networkId }) => {
			try {
				return result(
					await getNetworkIpAssignment(
						{ prisma, session: { user: { id: auth.userId, email: auth.email } } },
						networkId,
					),
				);
			} catch (error) {
				return failure(
					error instanceof Error ? error.message : "Unable to get IP assignment",
				);
			}
		},
	);

	server.registerTool(
		"set_network_ip_assignment",
		{
			description: "Update IP auto-assignment modes and/or replace IP assignment pools.",
			inputSchema: {
				networkId: z.string().describe("ZeroTier network ID"),
				v4AutoAssign: z.boolean().optional(),
				v6AssignMode: z
					.object({
						"6plane": z.boolean().optional(),
						rfc4193: z.boolean().optional(),
						zt: z.boolean().optional(),
					})
					.optional(),
				ipAssignmentPools: z
					.array(z.object({ ipRangeStart: z.string(), ipRangeEnd: z.string() }))
					.optional(),
			},
		},
		async (input) => {
			try {
				return result(
					await setNetworkIpAssignment(
						{ prisma, session: { user: { id: auth.userId, email: auth.email } } },
						input,
					),
				);
			} catch (error) {
				return failure(
					error instanceof Error ? error.message : "Unable to set IP assignment",
				);
			}
		},
	);

	server.registerTool(
		"get_member_status_events",
		{
			description: "Read paginated connection status events for an accessible network.",
			inputSchema: {
				networkId: z.string(),
				memberId: z.string().optional(),
				status: z.enum(["OFFLINE", "DIRECT", "RELAY"]).optional(),
				includeConnectionChanges: z.boolean().optional(),
				pageSize: z.number().int().min(1).max(100).optional(),
				cursor: z.object({ createdAt: z.string(), id: z.number().int() }).optional(),
			},
		},
		async (input) => {
			try {
				return result(
					await getMemberStatusEventsForNetwork(
						{ prisma, session: { user: { id: auth.userId, email: auth.email } } },
						input,
					),
				);
			} catch (error) {
				return failure(
					error instanceof Error ? error.message : "Unable to get member status events",
				);
			}
		},
	);

	server.registerTool(
		"get_member_notes",
		{
			description: "Read notes for an accessible network member.",
			inputSchema: { networkId: z.string(), memberId: z.string() },
		},
		async ({ networkId, memberId }) => {
			try {
				return result(
					await getMemberNotes(
						{ prisma, session: { user: { id: auth.userId, email: auth.email } } },
						networkId,
						memberId,
					),
				);
			} catch (error) {
				return failure(
					error instanceof Error ? error.message : "Unable to get member notes",
				);
			}
		},
	);

	server.registerTool(
		"set_member_notes",
		{
			description: "Replace notes for an accessible network member.",
			inputSchema: {
				networkId: z.string(),
				memberId: z.string(),
				notes: z.string().max(10000),
			},
		},
		async ({ networkId, memberId, notes }) => {
			try {
				return result(
					await setMemberNotes(
						{ prisma, session: { user: { id: auth.userId, email: auth.email } } },
						networkId,
						memberId,
						notes,
					),
				);
			} catch (error) {
				return failure(
					error instanceof Error ? error.message : "Unable to set member notes",
				);
			}
		},
	);

	server.registerTool(
		"get_instance_statistics",
		{
			description: "Get instance statistics. Requires an administrator API token.",
		},
		async () => {
			if (!auth.isAdmin) return failure("Administrator access is required.");
			try {
				const [
					users,
					networks,
					networkMembers,
					pendingUserInvitations,
					activeWebhooks,
					rootServer,
					globalOptions,
					loginsLast24h,
				] = await Promise.all([
					prisma.user.count(),
					prisma.network.count(),
					prisma.network_members.count(),
					prisma.invitation.count(),
					prisma.webhook.count(),
					prisma.planet.count(),
					prisma.globalOptions.findFirst({ where: { id: 1 } }),
					prisma.user.count({
						where: { lastLogin: { gte: new Date(Date.now() - 86400000) } },
					}),
				]);
				return result({
					users,
					networks,
					networkMembers,
					appVersion: globalSiteVersion,
					loginsLast24h,
					pendingUserInvitations,
					activeWebhooks,
					ztnetUptime: process.uptime(),
					registrationEnabled: globalOptions?.enableRegistration || false,
					hasPrivatRoot: !!rootServer,
				});
			} catch (error) {
				return failure(
					error instanceof Error ? error.message : "Unable to get statistics",
				);
			}
		},
	);

	return server;
}
