import { PrismaClient } from "@prisma/client";
import {
	getMemberNotes,
	listNetworkMembers,
	getNetworkMetadata,
	getNetworkRoutes,
	setMemberNotes,
	setNetworkDns,
	setNetworkIpAssignment,
	setNetworkMetadata,
	setNetworkRoutes,
} from "../../services/mcpNetworkService";
import { get_network, network_update } from "~/utils/ztApi";
import { sendWebhook } from "~/utils/webhook";

jest.mock("~/utils/ztApi", () => ({
	local_network_and_members: jest.fn().mockResolvedValue({ members: [] }),
	get_network: jest.fn().mockResolvedValue({
		routes: [],
		v4AssignMode: { zt: false },
		v6AssignMode: { zt: false },
	}),
	network_update: jest.fn().mockResolvedValue({}),
}));
jest.mock("~/utils/webhook", () => ({
	sendWebhook: jest.fn().mockResolvedValue(undefined),
}));

const prisma = new PrismaClient();
const ctx = { prisma, session: { user: { id: "owner", email: "owner@example.com" } } };
const networkId = "8056c2e21c000001";

beforeEach(() => {
	jest.clearAllMocks();
	prisma.network.findUnique = jest
		.fn()
		.mockResolvedValue({ authorId: "owner", organizationId: null });
	prisma.activityLog.create = jest.fn().mockResolvedValue({});
});

test("rejects reads and writes to a different user's network before controller access", async () => {
	prisma.network.findUnique = jest
		.fn()
		.mockResolvedValue({ authorId: "other", organizationId: null });
	await expect(getNetworkRoutes(ctx, networkId)).rejects.toThrow("access");
	await expect(
		setNetworkDns(ctx, { networkId, domain: "example.com", servers: ["1.1.1.1"] }),
	).rejects.toThrow("access");
	expect(get_network).not.toHaveBeenCalled();
	expect(network_update).not.toHaveBeenCalled();
	expect(sendWebhook).not.toHaveBeenCalled();
});

test("allows organization members to list network members", async () => {
	prisma.network.findUnique = jest.fn().mockResolvedValue({
		authorId: "other",
		organizationId: "org-1",
	});
	prisma.userOrganizationRole.findFirst = jest
		.fn()
		.mockResolvedValue({ role: "READ_ONLY" });
	await expect(listNetworkMembers(ctx, networkId)).resolves.toEqual([]);
});

test("reads metadata only after access is checked", async () => {
	prisma.network.findUnique = jest
		.fn()
		.mockResolvedValue({ authorId: "other", organizationId: null });
	await expect(getNetworkMetadata(ctx, networkId)).rejects.toThrow("access");
	expect(get_network).not.toHaveBeenCalled();
});

test("validates routes before writing and records an authorized change", async () => {
	await expect(
		setNetworkRoutes(ctx, { networkId, routes: [{ target: "invalid" }] }),
	).rejects.toThrow("Invalid route");
	expect(network_update).not.toHaveBeenCalled();
	await setNetworkRoutes(ctx, {
		networkId,
		routes: [{ target: "10.0.0.0/24", via: null }],
	});
	expect(network_update).toHaveBeenCalledWith(
		expect.objectContaining({
			nwid: networkId,
			updateParams: { routes: [{ target: "10.0.0.0/24", via: null }] },
		}),
	);
	expect(sendWebhook).toHaveBeenCalledWith(
		expect.objectContaining({ networkId, organizationId: undefined }),
	);
});

test("updates metadata and rejects invalid values before writing", async () => {
	prisma.network.update = jest.fn().mockResolvedValue({});
	await setNetworkMetadata(ctx, { networkId, name: " Office LAN ", mtu: 1500 });
	expect(network_update).toHaveBeenCalledWith(
		expect.objectContaining({ updateParams: expect.objectContaining({ mtu: 1500 }) }),
	);
	expect(prisma.network.update).toHaveBeenCalledWith(
		expect.objectContaining({ data: expect.objectContaining({ name: " Office LAN " }) }),
	);
	await expect(setNetworkMetadata(ctx, { networkId, mtu: 1200 })).rejects.toThrow("MTU");
	expect(network_update).toHaveBeenCalledTimes(1);
});

test("rejects invalid DNS and IP pools without writing", async () => {
	await expect(
		setNetworkDns(ctx, { networkId, domain: "example.com", servers: ["bad-ip"] }),
	).rejects.toThrow("DNS server");
	await expect(
		setNetworkIpAssignment(ctx, {
			networkId,
			ipAssignmentPools: [{ ipRangeStart: "10.0.0.1", ipRangeEnd: "bad-ip" }],
		}),
	).rejects.toThrow("Invalid IP assignment pool");
	expect(network_update).not.toHaveBeenCalled();
});

test("does not expose or update notes across networks and never logs their text", async () => {
	prisma.networkMemberNote.findFirst = jest.fn().mockResolvedValue(null);
	prisma.network_members.findUnique = jest.fn().mockResolvedValue(null);
	await getMemberNotes(ctx, networkId, "node");
	expect(prisma.networkMemberNote.findFirst).toHaveBeenCalledWith(
		expect.objectContaining({ where: { member: { nwid: networkId, id: "node" } } }),
	);
	await expect(setMemberNotes(ctx, networkId, "node", "private note")).rejects.toThrow(
		"Member not found",
	);
	expect(prisma.activityLog.create).not.toHaveBeenCalled();
	prisma.network_members.findUnique = jest
		.fn()
		.mockResolvedValue({ nodeid: 7, nwid_ref: { organizationId: null } });
	prisma.networkMemberNote.upsert = jest.fn().mockResolvedValue({});
	await setMemberNotes(ctx, networkId, "node", "private note");
	expect(prisma.networkMemberNote.upsert).toHaveBeenCalledWith(
		expect.objectContaining({ where: { nodeid: 7 } }),
	);
	expect(prisma.activityLog.create).toHaveBeenCalledWith(
		expect.objectContaining({
			data: expect.objectContaining({
				action: expect.not.stringContaining("private note"),
			}),
		}),
	);
});
