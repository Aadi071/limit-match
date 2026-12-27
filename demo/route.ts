import { z } from "zod";
import { prisma } from "@/lib/prisma";

const schema = z.object({
  displayName: z.string().trim().min(1).max(255),
});

export async function POST(request: Request) {
  const { displayName } = schema.parse(await request.json());
  const staff = await prisma.staff.create({ data: { displayName } });
  return Response.json(staff);
}
