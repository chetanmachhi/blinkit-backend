import { z } from "zod";

const objectIdRegex = /^[0-9a-fA-F]{24}$/;

export const loginSchema = z
  .object({
    phone: z.string().trim().min(10, "Enter a valid phone number").max(15),
    password: z.string().min(1, "Password is required").max(100),
  })
  .strict();

export const availabilitySchema = z
  .object({
    isOnline: z.boolean(),
  })
  .strict();

export const orderIdParamSchema = z
  .object({
    orderId: z.string().regex(objectIdRegex, "Invalid order ID format"),
  })
  .strict();

/** One GPS fix from the rider app. speed in m/s, accuracy in metres. */
export const locationSchema = z
  .object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
    heading: z.number().min(0).max(360).nullable().optional(),
    speed: z.number().min(0).max(100).nullable().optional(),
    accuracy: z.number().min(0).max(100000).nullable().optional(),
    /** Epoch milliseconds when the fix was taken on the device. */
    recordedAt: z.number().int().positive().optional(),
  })
  .strict();

export type LocationInput = z.infer<typeof locationSchema>;
