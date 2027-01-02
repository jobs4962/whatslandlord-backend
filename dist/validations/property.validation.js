"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.updatePropertySchema = exports.createPropertySchema = void 0;
const zod_1 = require("zod");
const validationHelpers_1 = require("./validationHelpers");
const propertyTypeEnum = zod_1.z.enum([
    'Apartment',
    'Commercial',
    'SingleFamily',
    'MultiFamily',
    'HOA',
    'Single Family',
    'Multi Family',
    'MUP',
    'Mixed-Use Property (MUP)',
]);
const propertyStatusEnum = zod_1.z.enum([
    'Active',
    'Inactive',
    'Under Review',
    'Archived',
    'Draft',
]);
exports.createPropertySchema = zod_1.z.object({
    body: zod_1.z.object({
        name: zod_1.z.string({ error: issue => issue.input === undefined ? 'Property Name is required' : undefined }).min(1, 'Property Name is required').max(255),
        type: propertyTypeEnum.default('Apartment'),
        status: propertyStatusEnum.default('Active'),
        ownershipPercentage: (0, validationHelpers_1.safeNumberSchema)(zod_1.z.number().min(0, 'Percentage cannot be negative').max(100, 'Percentage cannot exceed 100')).default(100),
        managementCompany: zod_1.z.string().max(255).optional(),
        address: zod_1.z.string().min(1, 'Address is required').max(500),
        streetAddress: zod_1.z.string().max(255).optional(),
        city: zod_1.z.string().max(100).optional(),
        state: zod_1.z.string().max(100).optional(),
        country: zod_1.z.string().max(100).default('USA'),
        zip: zod_1.z.string().max(20).optional(),
        nycBin: zod_1.z.string().max(50).optional(),
        yearBuilt: (0, validationHelpers_1.safeNumberSchema)(zod_1.z.number().int().min(1700, 'Year built must be at least 1700').max(new Date().getFullYear() + 5, 'Year built is invalid')).default(new Date().getFullYear()),
        squareFootage: (0, validationHelpers_1.safeNumberSchema)(zod_1.z.number().min(0, 'Square footage cannot be negative')).default(0),
        purchasePrice: (0, validationHelpers_1.safeNumberSchema)(zod_1.z.number().min(0, 'Purchase price cannot be negative')).default(0),
        currentValue: (0, validationHelpers_1.safeNumberSchema)(zod_1.z.number().min(0, 'Current value cannot be negative')).default(0),
        monthlyExpenses: (0, validationHelpers_1.safeNumberSchema)(zod_1.z.number().min(0, 'Monthly expenses cannot be negative')).default(0),
        ownerId: zod_1.z.string({ error: issue => issue.input === undefined ? 'Owner ID is required' : undefined }).uuid('Invalid Owner ID format'),
        totalFloors: (0, validationHelpers_1.safeNumberSchema)(zod_1.z.number().min(1)).optional(),
        totalBuildings: (0, validationHelpers_1.safeNumberSchema)(zod_1.z.number().min(1)).optional(),
        totalUnits: (0, validationHelpers_1.safeNumberSchema)(zod_1.z.number().min(1)).optional(),
        floors: (0, validationHelpers_1.safeNumberSchema)(zod_1.z.number().min(1)).optional(),
    }),
});
exports.updatePropertySchema = zod_1.z.object({
    params: zod_1.z.object({
        id: zod_1.z.string().uuid('Invalid property ID format'),
    }),
    body: zod_1.z.object({
        name: zod_1.z.string().min(1, 'Property Name cannot be empty').max(255).optional(),
        type: propertyTypeEnum.optional(),
        status: propertyStatusEnum.optional(),
        ownershipPercentage: (0, validationHelpers_1.safeNumberSchema)(zod_1.z.number().min(0, 'Percentage cannot be negative').max(100, 'Percentage cannot exceed 100')).optional(),
        managementCompany: zod_1.z.string().max(255).optional(),
        address: zod_1.z.string().min(1, 'Address cannot be empty').max(500).optional(),
        streetAddress: zod_1.z.string().max(255).optional(),
        city: zod_1.z.string().max(100).optional(),
        state: zod_1.z.string().max(100).optional(),
        country: zod_1.z.string().max(100).optional(),
        zip: zod_1.z.string().max(20).optional(),
        nycBin: zod_1.z.string().max(50).optional(),
        yearBuilt: (0, validationHelpers_1.safeNumberSchema)(zod_1.z.number().int().min(1700, 'Year built must be at least 1700').max(new Date().getFullYear() + 5, 'Year built is invalid')).optional(),
        squareFootage: (0, validationHelpers_1.safeNumberSchema)(zod_1.z.number().min(0, 'Square footage cannot be negative')).optional(),
        purchasePrice: (0, validationHelpers_1.safeNumberSchema)(zod_1.z.number().min(0, 'Purchase price cannot be negative')).optional(),
        currentValue: (0, validationHelpers_1.safeNumberSchema)(zod_1.z.number().min(0, 'Current value cannot be negative')).optional(),
        monthlyExpenses: (0, validationHelpers_1.safeNumberSchema)(zod_1.z.number().min(0, 'Monthly expenses cannot be negative')).optional(),
        ownerId: zod_1.z.string().uuid('Invalid Owner ID format').optional(),
        totalFloors: (0, validationHelpers_1.safeNumberSchema)(zod_1.z.number().min(1)).optional(),
        totalBuildings: (0, validationHelpers_1.safeNumberSchema)(zod_1.z.number().min(1)).optional(),
        totalUnits: (0, validationHelpers_1.safeNumberSchema)(zod_1.z.number().min(1)).optional(),
        floors: (0, validationHelpers_1.safeNumberSchema)(zod_1.z.number().min(1)).optional(),
    }),
});
