import { Role } from "@prisma/client";
import type { PrismaClient } from "@prisma/client";
import type { UserContext } from "~/types/ctx";
import { checkNetworkAccess } from "~/utils/networkAccess";
import {
	assertOrgMemberCap,
	enforceQuota,
} from "~/server/api/services/organizationQuotaService";
import * as ztController from "~/utils/ztApi";
import { isValidIP } from "~/server/api/utils/ipUtils";

interface MemberMcpContext {
	prisma: PrismaClient;
	session: { user: { id: string; email: string } };
}

export async function authorizeAndConfigureMember(
	ctx: MemberMcpContext,
	input: { networkId: string; memberId: string; name: string; ipAssignments?: string[] },
) {
	await checkNetworkAccess(ctx, input.networkId, Role.USER);
	await enforceQuota(() =>
		assertOrgMemberCap(ctx.prisma, input.networkId, input.memberId),
	);

	const ipAssignments = input.ipAssignments ?? [];
	if (ipAssignments.some((ip) => !isValidIP(ip))) {
		throw new Error("Invalid IP addresses provided");
	}

	const updateParams = {
		authorized: true,
		name: input.name,
		...(input.ipAssignments !== undefined && { ipAssignments }),
	};
	await ztController.member_update({
		ctx: ctx as unknown as UserContext,
		nwid: input.networkId,
		memberId: input.memberId,
		updateParams,
	});

	const existing = await ctx.prisma.network_members.findUnique({
		where: { id_nwid: { id: input.memberId, nwid: input.networkId } },
		select: { nodeid: true },
	});
	if (existing) {
		await ctx.prisma.network_members.update({
			where: { nodeid: existing.nodeid },
			data: {
				authorized: true,
				name: input.name,
				...(input.ipAssignments !== undefined && { ipAssignments }),
			},
		});
	} else {
		await ctx.prisma.network_members.upsert({
			where: { id_nwid: { id: input.memberId, nwid: input.networkId } },
			update: {
				authorized: true,
				name: input.name,
				...(input.ipAssignments !== undefined && { ipAssignments }),
			},
			create: {
				id: input.memberId,
				nwid: input.networkId,
				address: input.memberId,
				name: input.name,
				authorized: true,
				ipAssignments,
				creationTime: new Date(),
			},
		});
	}

	await ctx.prisma.activityLog.create({
		data: {
			action: `Authorized and configured member ${input.memberId} in network ${input.networkId}`,
			performedById: ctx.session.user.id,
			organizationId: (
				await ctx.prisma.network.findUnique({
					where: { nwid: input.networkId },
					select: { organizationId: true },
				})
			)?.organizationId,
		},
	});

	return {
		networkId: input.networkId,
		memberId: input.memberId,
		name: input.name,
		authorized: true,
		ipAssignments,
	};
}

export async function getNetworkMember(
	ctx: MemberMcpContext,
	input: { networkId: string; memberId: string },
) {
	await checkNetworkAccess(ctx, input.networkId, Role.READ_ONLY);
	const member = await ztController.member_details(
		ctx as unknown as UserContext,
		input.networkId,
		input.memberId,
	);
	const cachedMember = await ctx.prisma.network_members.findUnique({
		where: { id_nwid: { id: input.memberId, nwid: input.networkId } },
		select: { name: true, description: true, ipAssignments: true, authorized: true },
	});
	return {
		...member,
		name: cachedMember?.name ?? member.name,
		description: cachedMember?.description,
		ipAssignments: cachedMember?.ipAssignments ?? member.config?.ipAssignments,
		authorized: cachedMember?.authorized ?? member.config?.authorized,
	};
}

export async function updateNetworkMember(
	ctx: MemberMcpContext,
	input: {
		networkId: string;
		memberId: string;
		name?: string;
		ipAssignments?: string[];
		noAutoAssignIps?: boolean;
	},
) {
	await checkNetworkAccess(ctx, input.networkId, Role.USER);
	if (input.ipAssignments?.some((ip) => !isValidIP(ip))) {
		throw new Error("Invalid IP addresses provided");
	}

	const updateParams = {
		...(input.name !== undefined && { name: input.name }),
		...(input.ipAssignments !== undefined && { ipAssignments: input.ipAssignments }),
		...(input.noAutoAssignIps !== undefined && {
			noAutoAssignIps: input.noAutoAssignIps,
		}),
	};
	await ztController.member_update({
		ctx: ctx as unknown as UserContext,
		nwid: input.networkId,
		memberId: input.memberId,
		updateParams,
	});
	await ctx.prisma.network_members.update({
		where: { id_nwid: { id: input.memberId, nwid: input.networkId } },
		data: updateParams,
	});
	await ctx.prisma.activityLog.create({
		data: {
			action: `Updated member ${input.memberId} in network ${input.networkId}`,
			performedById: ctx.session.user.id,
			organizationId: (
				await ctx.prisma.network.findUnique({
					where: { nwid: input.networkId },
					select: { organizationId: true },
				})
			)?.organizationId,
		},
	});
	return { networkId: input.networkId, memberId: input.memberId, ...updateParams };
}

export async function deauthorizeNetworkMember(
	ctx: MemberMcpContext,
	input: { networkId: string; memberId: string },
) {
	await checkNetworkAccess(ctx, input.networkId, Role.USER);
	await ztController.member_update({
		ctx: ctx as unknown as UserContext,
		nwid: input.networkId,
		memberId: input.memberId,
		updateParams: { authorized: false },
	});
	await ctx.prisma.network_members.update({
		where: { id_nwid: { id: input.memberId, nwid: input.networkId } },
		data: { authorized: false },
	});
	await ctx.prisma.activityLog.create({
		data: {
			action: `Deauthorized member ${input.memberId} in network ${input.networkId}`,
			performedById: ctx.session.user.id,
			organizationId: (
				await ctx.prisma.network.findUnique({
					where: { nwid: input.networkId },
					select: { organizationId: true },
				})
			)?.organizationId,
		},
	});
	return { networkId: input.networkId, memberId: input.memberId, authorized: false };
}
