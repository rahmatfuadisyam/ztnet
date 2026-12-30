import { PrismaClient } from "@prisma/client";
import {
	authorizeAndConfigureMember,
	deauthorizeNetworkMember,
	getNetworkMember,
	updateNetworkMember,
} from "../../services/memberMcpService";
import { member_update } from "~/utils/ztApi";

jest.mock("~/utils/ztApi", () => ({
	member_update: jest.fn().mockResolvedValue({}),
	member_details: jest
		.fn()
		.mockResolvedValue({ id: "a1b2c3d4e5", name: "Controller Name", config: {} }),
}));

const prisma = new PrismaClient();
const ctx = { prisma, session: { user: { id: "owner", email: "owner@example.com" } } };
const input = {
	networkId: "8056c2e21c000001",
	memberId: "a1b2c3d4e5",
	name: "Laptop Rahmat",
	ipAssignments: ["10.147.17.25"],
};

beforeEach(() => {
	jest.clearAllMocks();
	prisma.network.findUnique = jest
		.fn()
		.mockResolvedValue({ authorId: "owner", organizationId: null });
	prisma.network_members.findUnique = jest.fn().mockResolvedValue(null);
	prisma.network_members.update = jest.fn().mockResolvedValue({});
	prisma.network_members.upsert = jest.fn().mockResolvedValue({});
	prisma.activityLog.create = jest.fn().mockResolvedValue({});
});

test("authorizes a member, assigns IPs, and stores its name", async () => {
	await expect(authorizeAndConfigureMember(ctx, input)).resolves.toMatchObject({
		memberId: input.memberId,
		name: input.name,
		authorized: true,
		ipAssignments: input.ipAssignments,
	});
	expect(member_update).toHaveBeenCalledWith(
		expect.objectContaining({
			memberId: input.memberId,
			updateParams: {
				authorized: true,
				name: input.name,
				ipAssignments: input.ipAssignments,
			},
		}),
	);
	expect(prisma.network_members.upsert).toHaveBeenCalled();
});

test("rejects invalid IPs before changing the controller", async () => {
	await expect(
		authorizeAndConfigureMember(ctx, { ...input, ipAssignments: ["not-an-ip"] }),
	).rejects.toThrow("Invalid IP");
	expect(member_update).not.toHaveBeenCalled();
});

test("reads member details", async () => {
	await expect(getNetworkMember(ctx, input)).resolves.toMatchObject({
		id: input.memberId,
		name: "Controller Name",
	});
});

test("updates and deauthorizes a member", async () => {
	await expect(
		updateNetworkMember(ctx, {
			networkId: input.networkId,
			memberId: input.memberId,
			name: "Updated Laptop",
			ipAssignments: input.ipAssignments,
		}),
	).resolves.toMatchObject({ name: "Updated Laptop" });
	await expect(deauthorizeNetworkMember(ctx, input)).resolves.toMatchObject({
		authorized: false,
	});
	expect(member_update).toHaveBeenCalledTimes(2);
});

test("rejects a user without network access", async () => {
	prisma.network.findUnique = jest
		.fn()
		.mockResolvedValue({ authorId: "other", organizationId: null });
	await expect(authorizeAndConfigureMember(ctx, input)).rejects.toThrow("access");
	expect(member_update).not.toHaveBeenCalled();
});
