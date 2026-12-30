import { Role } from "@prisma/client";
import {
	serializeMemberRow,
	preferredMemberName,
} from "~/server/api/services/memberService";
import type { PrismaClient } from "@prisma/client";
import { assertOrgNetworkCanBePublic, enforceQuota } from "./organizationQuotaService";
import type { UserContext } from "~/types/ctx";
import { checkNetworkAccess, checkNetworkConfigAccess } from "~/utils/networkAccess";
import * as ztController from "~/utils/ztApi";
import { isValidCIDR, isValidDns, isValidIP } from "~/server/api/utils/ipUtils";
import {
	queryMemberStatusEvents,
	isMemberStatusLogEnabled,
} from "./memberStatusLogService";
const MEMBER_NOTES_MAX_LENGTH = 10000;
import { sendWebhook } from "~/utils/webhook";
import { HookType, type NetworkConfigChanged } from "~/types/webhooks";

export interface McpNetworkContext {
	prisma: PrismaClient;
	session: { user: { id: string; email: string } };
}

const controllerContext = (ctx: McpNetworkContext) => ctx as unknown as UserContext;

async function recordNetworkConfigChange(
	ctx: McpNetworkContext,
	networkId: string,
	organizationId: string | null,
	setting: string,
	changes: NetworkConfigChanged["changes"],
) {
	await ctx.prisma.activityLog.create({
		data: {
			action: `Changed network ${networkId} ${setting}`,
			performedById: ctx.session.user.id,
			organizationId,
		},
	});
	await sendWebhook<NetworkConfigChanged>({
		hookType: HookType.NETWORK_CONFIG_CHANGED,
		organizationId: organizationId ?? undefined,
		userId: ctx.session.user.id,
		userEmail: ctx.session.user.email,
		networkId,
		changes,
	});
}

async function networkOrganizationId(ctx: McpNetworkContext, networkId: string) {
	const network = await ctx.prisma.network.findUnique({
		where: { nwid: networkId },
		select: { organizationId: true },
	});
	if (!network) throw new Error("Network not found");
	return network.organizationId;
}

export async function getNetworkMetadata(ctx: McpNetworkContext, networkId: string) {
	await checkNetworkAccess(ctx, networkId, Role.READ_ONLY);
	const stored = await ctx.prisma.network.findUnique({
		where: { nwid: networkId },
		select: { name: true, description: true },
	});
	const network = await ztController.get_network(
		controllerContext(ctx),
		networkId,
		false,
	);
	return {
		networkId,
		name: stored?.name ?? network?.name ?? null,
		description: stored?.description ?? null,
		private: network?.private,
		mtu: network?.mtu,
		multicastLimit: network?.multicastLimit,
		enableBroadcast: network?.enableBroadcast,
	};
}

export async function setNetworkMetadata(
	ctx: McpNetworkContext,
	input: {
		networkId: string;
		name?: string;
		description?: string;
		private?: boolean;
		mtu?: number;
		multicastLimit?: number;
		enableBroadcast?: boolean;
	},
) {
	await checkNetworkAccess(ctx, input.networkId, Role.USER);
	const { networkId, name, description, ...controllerFields } = input;
	const changes = {
		...(name !== undefined && { name }),
		...(description !== undefined && { description }),
		...(controllerFields.private !== undefined && { private: controllerFields.private }),
		...(controllerFields.mtu !== undefined && { mtu: controllerFields.mtu }),
		...(controllerFields.multicastLimit !== undefined && {
			multicastLimit: controllerFields.multicastLimit,
		}),
		...(controllerFields.enableBroadcast !== undefined && {
			enableBroadcast: controllerFields.enableBroadcast,
		}),
	};
	if (!Object.keys(changes).length)
		throw new Error("Provide a network property to update");
	if (name !== undefined && !name.trim()) throw new Error("Network name cannot be empty");
	if (
		controllerFields.mtu !== undefined &&
		(!Number.isInteger(controllerFields.mtu) ||
			controllerFields.mtu < 1280 ||
			controllerFields.mtu > 10000)
	)
		throw new Error("MTU must be an integer between 1280 and 10000");
	if (
		controllerFields.multicastLimit !== undefined &&
		(!Number.isInteger(controllerFields.multicastLimit) ||
			controllerFields.multicastLimit < 0)
	)
		throw new Error("Multicast limit must be a non-negative integer");
	if (controllerFields.private === false) {
		await enforceQuota(() => assertOrgNetworkCanBePublic(ctx.prisma, networkId));
	}
	const organizationId = await networkOrganizationId(ctx, networkId);
	const controllerChanges = {
		...(name !== undefined && { name }),
		...(controllerFields.private !== undefined && { private: controllerFields.private }),
		...(controllerFields.mtu !== undefined && { mtu: controllerFields.mtu }),
		...(controllerFields.multicastLimit !== undefined && {
			multicastLimit: controllerFields.multicastLimit,
		}),
		...(controllerFields.enableBroadcast !== undefined && {
			enableBroadcast: controllerFields.enableBroadcast,
		}),
	};
	if (Object.keys(controllerChanges).length) {
		await ztController.network_update({
			ctx: controllerContext(ctx),
			nwid: networkId,
			central: false,
			updateParams: controllerChanges,
		});
	}
	if (name !== undefined || description !== undefined) {
		await ctx.prisma.network.update({
			where: { nwid: networkId },
			data: {
				...(name !== undefined && { name }),
				...(description !== undefined && { description }),
			},
		});
	}
	await recordNetworkConfigChange(ctx, networkId, organizationId, "metadata", changes);
	return { networkId, ...changes };
}

export async function listNetworkMembers(ctx: McpNetworkContext, networkId: string) {
	await checkNetworkAccess(ctx, networkId, Role.READ_ONLY);
	const data = await ztController.local_network_and_members(
		controllerContext(ctx),
		networkId,
	);
	return Promise.all(
		data.members.map(async (member) => {
			const dbMember = await ctx.prisma.network_members.findUnique({
				where: { id_nwid: { nwid: networkId, id: member.id } },
			});
			return {
				...serializeMemberRow(dbMember),
				...member,
				name: preferredMemberName(dbMember?.name, member.name),
			};
		}),
	);
}

export async function getNetworkRoutes(ctx: McpNetworkContext, networkId: string) {
	await checkNetworkAccess(ctx, networkId, Role.READ_ONLY);
	const network = await ztController.get_network(
		controllerContext(ctx),
		networkId,
		false,
	);
	return { networkId, routes: network?.routes ?? [] };
}

export async function setNetworkRoutes(
	ctx: McpNetworkContext,
	input: { networkId: string; routes: { target: string; via?: string | null }[] },
) {
	await checkNetworkConfigAccess(ctx, input.networkId);
	for (const route of input.routes) {
		if (!isValidCIDR(route.target))
			throw new Error(`Invalid route target: ${route.target}`);
		if (route.via && route.via !== "lan" && !isValidIP(route.via)) {
			throw new Error(`Invalid route gateway: ${route.via}`);
		}
	}
	const organizationId = await networkOrganizationId(ctx, input.networkId);
	const updated = await ztController.network_update({
		ctx: controllerContext(ctx),
		nwid: input.networkId,
		central: false,
		updateParams: { routes: input.routes },
	});
	await recordNetworkConfigChange(
		ctx,
		input.networkId,
		organizationId,
		"managed routes",
		{ routes: input.routes },
	);
	return { networkId: input.networkId, routes: updated?.routes ?? input.routes };
}

export async function getNetworkDns(ctx: McpNetworkContext, networkId: string) {
	await checkNetworkAccess(ctx, networkId, Role.READ_ONLY);
	const network = await ztController.get_network(
		controllerContext(ctx),
		networkId,
		false,
	);
	return { networkId, dns: network?.dns ?? null };
}

export async function setNetworkDns(
	ctx: McpNetworkContext,
	input: { networkId: string; domain?: string; servers?: string[]; clear?: boolean },
) {
	await checkNetworkConfigAccess(ctx, input.networkId);
	const dns = input.clear
		? { domain: "", servers: [] }
		: { domain: input.domain ?? "", servers: input.servers ?? [] };
	if (
		!input.clear &&
		(!isValidDns(dns.domain) ||
			dns.servers.length === 0 ||
			dns.servers.some((ip) => !isValidIP(ip)))
	) {
		throw new Error("A valid DNS domain and at least one valid DNS server are required");
	}
	const organizationId = await networkOrganizationId(ctx, input.networkId);
	const updated = await ztController.network_update({
		ctx: controllerContext(ctx),
		nwid: input.networkId,
		central: false,
		updateParams: { dns },
	});
	await recordNetworkConfigChange(ctx, input.networkId, organizationId, "DNS", { dns });
	return { networkId: input.networkId, dns: updated?.dns ?? dns };
}

export async function getNetworkIpAssignment(ctx: McpNetworkContext, networkId: string) {
	await checkNetworkAccess(ctx, networkId, Role.READ_ONLY);
	const network = await ztController.get_network(
		controllerContext(ctx),
		networkId,
		false,
	);
	return {
		networkId,
		v4AssignMode: network?.v4AssignMode,
		v6AssignMode: network?.v6AssignMode,
		ipAssignmentPools: network?.ipAssignmentPools ?? [],
	};
}

export async function setNetworkIpAssignment(
	ctx: McpNetworkContext,
	input: {
		networkId: string;
		v4AutoAssign?: boolean;
		v6AssignMode?: { "6plane"?: boolean; rfc4193?: boolean; zt?: boolean };
		ipAssignmentPools?: { ipRangeStart: string; ipRangeEnd: string }[];
	},
) {
	await checkNetworkConfigAccess(ctx, input.networkId);
	if (
		input.v4AutoAssign === undefined &&
		input.v6AssignMode === undefined &&
		input.ipAssignmentPools === undefined
	)
		throw new Error("Provide at least one IP assignment setting");
	if (
		input.ipAssignmentPools?.some(
			(pool) =>
				!isValidIP(pool.ipRangeStart) ||
				!isValidIP(pool.ipRangeEnd) ||
				pool.ipRangeStart.includes(":") !== pool.ipRangeEnd.includes(":"),
		)
	)
		throw new Error("Invalid IP assignment pool");
	const network = await ztController.get_network(
		controllerContext(ctx),
		input.networkId,
		false,
	);
	const updateParams = {
		...(input.v4AutoAssign !== undefined && {
			v4AssignMode: { ...network.v4AssignMode, zt: input.v4AutoAssign },
		}),
		...(input.v6AssignMode !== undefined && {
			v6AssignMode: { ...network.v6AssignMode, ...input.v6AssignMode },
		}),
		...(input.ipAssignmentPools !== undefined && {
			ipAssignmentPools: input.ipAssignmentPools,
		}),
	};
	const organizationId = await networkOrganizationId(ctx, input.networkId);
	await ztController.network_update({
		ctx: controllerContext(ctx),
		nwid: input.networkId,
		central: false,
		updateParams,
	});
	await recordNetworkConfigChange(
		ctx,
		input.networkId,
		organizationId,
		"IP assignment",
		updateParams,
	);
	return { networkId: input.networkId, ...updateParams };
}

export async function getMemberStatusEventsForNetwork(
	ctx: McpNetworkContext,
	input: {
		networkId: string;
		memberId?: string;
		status?: "OFFLINE" | "DIRECT" | "RELAY";
		includeConnectionChanges?: boolean;
		pageSize?: number;
		cursor?: { createdAt: string; id: number };
	},
) {
	await checkNetworkAccess(ctx, input.networkId, Role.READ_ONLY);
	if (!(await isMemberStatusLogEnabled())) {
		return {
			enabled: false,
			events: [],
			nextCursor: null,
			total: 0,
			totalIsCapped: false,
			pageSize: input.pageSize ?? 25,
		};
	}
	return {
		enabled: true,
		...(await queryMemberStatusEvents({
			nwid: input.networkId,
			address: input.memberId,
			status: input.status,
			includeConnectionChanges: input.includeConnectionChanges,
			pageSize: input.pageSize,
			cursor: input.cursor
				? { createdAt: new Date(input.cursor.createdAt), id: input.cursor.id }
				: undefined,
		})),
	};
}

export async function getMemberNotes(
	ctx: McpNetworkContext,
	networkId: string,
	memberId: string,
) {
	await checkNetworkAccess(ctx, networkId, Role.USER);
	const note = await ctx.prisma.networkMemberNote.findFirst({
		where: { member: { nwid: networkId, id: memberId } },
		select: { notes: true, updatedAt: true },
	});
	return {
		networkId,
		memberId,
		notes: note?.notes ?? "",
		updatedAt: note?.updatedAt ?? null,
	};
}

export async function setMemberNotes(
	ctx: McpNetworkContext,
	networkId: string,
	memberId: string,
	notes: string,
) {
	await checkNetworkAccess(ctx, networkId, Role.USER);
	if (notes.length > MEMBER_NOTES_MAX_LENGTH)
		throw new Error(`Notes cannot exceed ${MEMBER_NOTES_MAX_LENGTH} characters`);
	const member = await ctx.prisma.network_members.findUnique({
		where: { id_nwid: { id: memberId, nwid: networkId } },
		select: { nodeid: true, nwid_ref: { select: { organizationId: true } } },
	});
	if (!member) throw new Error("Member not found");
	const trimmedNotes = notes.trim();
	if (trimmedNotes) {
		await ctx.prisma.networkMemberNote.upsert({
			where: { nodeid: member.nodeid },
			create: {
				nodeid: member.nodeid,
				notes: trimmedNotes,
				updatedById: ctx.session.user.id,
			},
			update: { notes: trimmedNotes, updatedById: ctx.session.user.id },
		});
	} else {
		await ctx.prisma.networkMemberNote.deleteMany({
			where: { nodeid: member.nodeid },
		});
	}
	await ctx.prisma.activityLog.create({
		data: {
			action: `${trimmedNotes ? "Updated" : "Cleared"} notes of member ${memberId} in network ${networkId}`,
			performedById: ctx.session.user.id,
			organizationId: member.nwid_ref.organizationId,
		},
	});
	return { networkId, memberId, hasNotes: !!trimmedNotes };
}
