import { z } from 'zod';

const tenantStatusEnum = z.enum(['Active', 'Inactive', 'Pending']);

export const createTenantSchema = z.object({
  body: z.object({
    firstName: z.string({ error: issue => issue.input === undefined ? 'First name is required' : undefined }).trim().min(1, 'First name is required').max(100),
    lastName: z.string({ error: issue => issue.input === undefined ? 'Last name is required' : undefined }).trim().min(1, 'Last name is required').max(100),
    email: z.string({ error: issue => issue.input === undefined ? 'Email is required' : undefined }).trim().email('Invalid email address format').max(255),
    phone: z.string({ error: issue => issue.input === undefined ? 'Phone number is required' : undefined }).trim().min(1, 'Phone number is required').max(30),
    unitId: z.string().uuid('Invalid Unit ID format').optional().nullable(),
    status: tenantStatusEnum.default('Pending'),
    password: z.string({ error: issue => issue.input === undefined ? 'Password is required' : undefined }).min(6, 'Password must be at least 6 characters'),
    dob: z.string().optional().nullable(),
    preferredName: z.string().optional().nullable(),
    altPhone: z.string().optional().nullable(),
    moveInDate: z.string().optional().nullable(),
    invoiceStartDate: z.string().optional().nullable(),
    gender: z.string().optional().nullable(),
    previousBalance: z.union([z.number(), z.string()]).optional().nullable(),
    openingBalance: z.union([z.number(), z.string()]).optional().nullable(),
  }),
});

export const updateTenantSchema = z.object({
  params: z.object({
    id: z.string().uuid('Invalid tenant ID format'),
  }),
  body: z.object({
    firstName: z.string().trim().min(1, 'First name cannot be empty').max(100).optional(),
    lastName: z.string().trim().min(1, 'Last name cannot be empty').max(100).optional(),
    email: z.string().trim().email('Invalid email address format').max(255).optional(),
    phone: z.string().trim().min(1, 'Phone number cannot be empty').max(30).optional(),
    unitId: z.string().uuid('Invalid Unit ID format').optional().nullable(),
    status: tenantStatusEnum.optional(),
    password: z.string().min(6, 'Password must be at least 6 characters').optional().nullable().or(z.literal('')),
    dob: z.string().optional().nullable(),
    nationality: z.string().optional().nullable(),
    idType: z.string().optional().nullable(),
    idNumber: z.string().optional().nullable(),
    emergencyName: z.string().optional().nullable(),
    emergencyRelationship: z.string().optional().nullable(),
    emergencyPhone: z.string().optional().nullable(),
    employer: z.string().optional().nullable(),
    position: z.string().optional().nullable(),
    monthlyIncome: z.union([z.number(), z.string()]).optional().nullable(),
    employmentStatus: z.string().optional().nullable(),
    currentAddress: z.string().optional().nullable(),
    previousAddress: z.string().optional().nullable(),
    preferredName: z.string().optional().nullable(),
    altPhone: z.string().optional().nullable(),
    gender: z.string().optional().nullable(),
    previousBalance: z.union([z.number(), z.string()]).optional().nullable(),
    openingBalance: z.union([z.number(), z.string()]).optional().nullable(),
  }),
});
