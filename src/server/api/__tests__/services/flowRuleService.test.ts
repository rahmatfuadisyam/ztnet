import { PrismaClient } from "@prisma/client";
import { getFlowRule, setFlowRule } from "../../services/flowRuleService";
import { network_update } from "~/utils/ztApi";
import { sendWebhook } from "~/utils/webhook";

jest.mock("~/utils/ztApi", () => ({ network_update: jest.fn() }));
jest.mock("~/utils/webhook", () => ({ sendWebhook: jest.fn() }));

const prisma = new PrismaClient();
const ctx = { prisma, session: { user: { id: "owner", email: "owner@example.com" } } };
const input = { networkId: "8056c2e21c000001", flowRule: "accept;" };

beforeEach(() => {
	jest.clearAllMocks();
	prisma.network.findUnique = jest.fn().mockResolvedValue({
		authorId: "owner",
		organizationId: null,
		flowRule: "drop;",
	});
	prisma.network.update = jest.fn().mockResolvedValue({});
	prisma.activityLog.create = jest.fn().mockResolvedValue({});
	prisma.organizationSettings.findUnique = jest.fn().mockResolvedValue(null);
});

test("reads saved rules", async () => {
	await expect(getFlowRule(ctx, input.networkId)).resolves.toBe("drop;");
});

test("compiles, applies and persists rules", async () => {
	await expect(setFlowRule(ctx, input)).resolves.toEqual(input);
	expect(network_update).toHaveBeenCalledWith(
		expect.objectContaining({
			nwid: input.networkId,
			updateParams: expect.objectContaining({ rules: [{ type: "ACTION_ACCEPT" }] }),
		}),
	);
	expect(prisma.network.update).toHaveBeenCalledWith(
		expect.objectContaining({
			data: expect.objectContaining({ flowRule: "accept;" }),
		}),
	);
	expect(sendWebhook).toHaveBeenCalledTimes(1);
});

test("invalid rules cause no writes", async () => {
	await expect(setFlowRule(ctx, { ...input, flowRule: "invalid;" })).rejects.toThrow(
		"parsing Flow Rules",
	);
	expect(network_update).not.toHaveBeenCalled();
	expect(prisma.network.update).not.toHaveBeenCalled();
	expect(prisma.activityLog.create).not.toHaveBeenCalled();
});

test("non-owner cannot read or write rules", async () => {
	const other = {
		...ctx,
		session: { user: { id: "other", email: "other@example.com" } },
	};
	await expect(getFlowRule(other, input.networkId)).rejects.toThrow();
	await expect(setFlowRule(other, input)).rejects.toThrow();
	expect(network_update).not.toHaveBeenCalled();
	expect(prisma.network.update).not.toHaveBeenCalled();
	expect(prisma.activityLog.create).not.toHaveBeenCalled();
});

test("organization member below configuration role cannot write", async () => {
	prisma.network.findUnique = jest
		.fn()
		.mockResolvedValue({ authorId: "owner", organizationId: "org" });
	prisma.organizationSettings.findUnique = jest
		.fn()
		.mockResolvedValue({ networkConfigRole: "ADMIN" });
	prisma.userOrganizationRole.findFirst = jest
		.fn()
		.mockResolvedValue({ role: "READ_ONLY" });
	await expect(setFlowRule(ctx, input)).rejects.toThrow();
	expect(network_update).not.toHaveBeenCalled();
	expect(prisma.activityLog.create).not.toHaveBeenCalled();
});
