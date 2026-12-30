import type { PrismaClient } from "@prisma/client";
import RuleCompiler from "~/utils/rule-compiler";
import type { CapabilitiesByName } from "~/types/local/member";
import type { TagsByName } from "~/types/local/network";
import type { UserContext } from "~/types/ctx";
import { checkNetworkConfigAccess } from "~/utils/networkAccess";
import * as ztController from "~/utils/ztApi";
import { sendWebhook } from "~/utils/webhook";
import { HookType, type NetworkConfigChanged } from "~/types/webhooks";

interface FlowRuleContext {
	prisma: PrismaClient;
	session: { user: { id: string; email: string } };
}

export const DEFAULT_NETWORK_FLOW_RULE = `#
# This is a default rule set that allows IPv4 and IPv6 traffic but otherwise
# behaves like a standard Ethernet switch.
#
# Allow only IPv4, IPv4 ARP, and IPv6 Ethernet frames.
#
drop
  not ethertype ipv4
  and not ethertype arp
  and not ethertype ipv6
;
#
# Accept anything else. This is required since default is 'drop'.
accept;`;

export async function getFlowRule(ctx: FlowRuleContext, networkId: string) {
	await checkNetworkConfigAccess(ctx, networkId);
	const network = await ctx.prisma.network.findUnique({
		where: { nwid: networkId },
		select: { flowRule: true },
	});
	return network?.flowRule || DEFAULT_NETWORK_FLOW_RULE;
}

export async function setFlowRule(
	ctx: FlowRuleContext,
	input: { networkId: string; flowRule: string },
) {
	await checkNetworkConfigAccess(ctx, input.networkId);

	const network = await ctx.prisma.network.findUnique({
		where: { nwid: input.networkId },
		select: { organizationId: true },
	});
	if (!network) throw new Error("Network not found");

	const rules = [];
	const capabilities: Record<string, CapabilitiesByName> = {};
	const tags: TagsByName = {};
	const compilerError = RuleCompiler(input.flowRule, rules, capabilities, tags) as
		| string[]
		| undefined;
	if (compilerError) {
		throw new Error(
			`ERROR parsing Flow Rules at line ${compilerError[0]} column ${compilerError[1]}: ${compilerError[2]}`,
		);
	}

	const capabilitiesArray = [];
	const capabilitiesByName: Record<string, number> = {};
	for (const name in capabilities) {
		const capability = capabilities[name];
		capabilitiesArray.push(capability);
		capabilitiesByName[name] = capability.id;
	}

	const tagsArray = [];
	for (const name in tags) {
		const tag = tags[name];
		const defaultValue = tag.default as unknown;
		tagsArray.push({
			id: tag.id,
			default: defaultValue || defaultValue === 0 ? defaultValue : null,
		});
	}

	await ztController.network_update({
		ctx: ctx as unknown as UserContext,
		nwid: input.networkId,
		updateParams: {
			rules,
			capabilities: capabilitiesArray,
			tags: tagsArray,
			capabilitiesByName,
			tagsByName: tags,
			rulesSource: "#",
		},
	});

	await ctx.prisma.activityLog.create({
		data: {
			action: `Updated flow route for network ${input.networkId}`,
			performedById: ctx.session.user.id,
			organizationId: network.organizationId,
		},
	});

	await sendWebhook<NetworkConfigChanged>({
		hookType: HookType.NETWORK_CONFIG_CHANGED,
		organizationId: network.organizationId || undefined,
		userId: ctx.session.user.id,
		userEmail: ctx.session.user.email,
		networkId: input.networkId,
		changes: { rulesSource: input.flowRule },
	});

	await ctx.prisma.network.update({
		where: { nwid: input.networkId },
		data: {
			flowRule: input.flowRule,
			tagsByName: JSON.parse(JSON.stringify(tags)),
			capabilitiesByName,
		},
	});

	return { networkId: input.networkId, flowRule: input.flowRule };
}
