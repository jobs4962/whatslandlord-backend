import { Response, NextFunction } from 'express';
import prisma from '../config/database';
import { sendSuccess } from '../utils/apiResponse';
import { AuthenticatedRequest } from '../middlewares/auth.middleware';
import { createNotification } from '../services/notification.helper';
import { getSoftDeletedSets, isDeletedUnitRecord } from '../utils/restoreBinFilter';

class ServiceRequestController {
  async getAll(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const companyId = req.user?.companyId;
      if (!companyId) {
        return sendSuccess({ res, data: [] });
      }
      const softDeleted = await getSoftDeletedSets(companyId);
      const rawRequests = await prisma.serviceRequest.findMany({
        where: { companyId },
        orderBy: { createdAt: 'desc' },
      });
      const requests = rawRequests.filter((r: any) => {
        if (softDeleted.serviceRequests.has(r.id)) return false;
        if (r.propertyId && (softDeleted.properties.has(r.propertyId) || softDeleted.inactiveProperties.has(r.propertyId))) return false;
        if (r.tenantId && softDeleted.tenants.has(r.tenantId)) return false;
        if (isDeletedUnitRecord(softDeleted, r.propertyId, r.unitNumber)) return false;
        return true;
      });



      const formatted = requests.map((r: any, index: number) => ({
        ...r,
        id: r.id,
        requestNumber: `SR-${2001 + index}`,
        messages: (() => {
          try { return JSON.parse(r.messages as string); } catch { return []; }
        })(),
        createdAt: r.createdAt ? new Date(r.createdAt).toISOString().split('T')[0] : new Date().toISOString().split('T')[0],
      }));

      return sendSuccess({ res, data: formatted });
    } catch (error) {
      next(error);
    }
  }

  async getById(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const id = req.params.id as string;
      const companyId = req.user?.companyId;
      if (!companyId) {
        return res.status(404).json({ success: false, error: { message: 'Service request not found' } });
      }
      const request = await prisma.serviceRequest.findFirst({
        where: { id, companyId },
      });
      if (!request) {
        return res.status(404).json({ success: false, error: { message: 'Service request not found' } });
      }
      return sendSuccess({ res, data: {
        ...request,
        messages: (() => {
          try { return JSON.parse(request.messages as string); } catch { return []; }
        })(),
      }});
    } catch (error) {
      next(error);
    }
  }

  async create(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const {
        title, description, propertyId, propertyName, unitNumber,
        tenantId, tenantName, priority, status, category,
        assignedVendorId, assignedVendorName, assignedTechnician,
        estimatedCost, cost, scheduledDate, notes,
      } = req.body;
      const companyId = req.user?.companyId;

      let finalVendorId = assignedVendorId || null;
      let finalVendorName = assignedVendorName || null;
      let finalTechnician = assignedTechnician || null;

      // Auto-resolve tenantId if not provided (e.g. from Web Manager form)
      let resolvedTenantId = tenantId || null;
      let resolvedTenantName = tenantName || null;

      if (!resolvedTenantId && req.body.unitId) {
        const unitTenant = await prisma.tenant.findFirst({
          where: { unitId: req.body.unitId },
        });
        if (unitTenant) {
          resolvedTenantId = unitTenant.id;
          if (!resolvedTenantName || resolvedTenantName === 'Unknown Tenant') {
            resolvedTenantName = `${unitTenant.firstName} ${unitTenant.lastName}`.trim();
          }
        }
      }

      if (!resolvedTenantId && unitNumber && propertyId && propertyId !== 'default') {
        const unit = await prisma.unit.findFirst({
          where: { propertyId, unitNumber },
          include: { tenants: true },
        });
        if (unit?.tenants && unit.tenants.length > 0) {
          resolvedTenantId = unit.tenants[0].id;
          if (!resolvedTenantName || resolvedTenantName === 'Unknown Tenant') {
            resolvedTenantName = `${unit.tenants[0].firstName} ${unit.tenants[0].lastName}`.trim();
          }
        }
      }

      if (!resolvedTenantId && resolvedTenantName && resolvedTenantName !== 'Unknown Tenant') {
        const parts = resolvedTenantName.trim().split(' ');
        const first = parts[0];
        const last = parts.slice(1).join(' ');
        const matchedTenant = await prisma.tenant.findFirst({
          where: {
            OR: [
              { firstName: { contains: first } },
              ...(last ? [{ lastName: { contains: last } }] : []),
            ],
            ...(companyId ? { companyId } : {}),
          },
        });
        if (matchedTenant) {
          resolvedTenantId = matchedTenant.id;
        }
      }

      // Auto-assign matching vendor if not manually specified
      if (!finalVendorId) {
        const reqCategory = (category || 'General').toLowerCase();
        const vendor = await prisma.vendor.findFirst({
          where: companyId
            ? { companyId, serviceType: { contains: reqCategory } }
            : { serviceType: { contains: reqCategory } },
          orderBy: { rating: 'desc' },
        });

        if (vendor) {
          finalVendorId = vendor.id;
          finalVendorName = vendor.companyName;
          finalTechnician = `${vendor.contactName} (Lead Technician)`;
        } else {
          const fallbackVendor = await prisma.vendor.findFirst({
            where: companyId ? { companyId } : {},
            orderBy: { rating: 'desc' },
          });
          if (fallbackVendor) {
            finalVendorId = fallbackVendor.id;
            finalVendorName = fallbackVendor.companyName;
            finalTechnician = `${fallbackVendor.contactName} (Lead Technician)`;
          }
        }
      }

      const request = await prisma.serviceRequest.create({
        data: {
          title: title || 'Untitled Request',
          description: description || '',
          propertyId: propertyId || 'default',
          propertyName: propertyName || 'Unknown Property',
          unitNumber: unitNumber || '',
          tenantId: resolvedTenantId,
          tenantName: resolvedTenantName || 'Unknown Tenant',
          priority: priority || 'Normal',
          status: status || (finalVendorId ? 'Assigned' : 'New'),
          category: category || 'General',
          assignedVendorId: finalVendorId,
          assignedVendorName: finalVendorName,
          assignedTechnician: finalTechnician,
          estimatedCost: estimatedCost ? parseFloat(estimatedCost) : null,
          cost: cost ? parseFloat(cost) : null,
          scheduledDate: scheduledDate || null,
          notes: notes || null,
          messages: '[]',
          companyId,
        },
      });

      // Dispatch Notifications
      await createNotification({
        title: 'New Service Request',
        message: `Request "${title || 'Maintenance'}" submitted by ${tenantName || 'Resident'} for ${propertyName || 'Property'} (Unit ${unitNumber || 'N/A'})`,
        role: 'Property Manager',
        companyId,
        targetId: request.id,
        targetUrl: '/maintenance',
      });

      await createNotification({
        title: 'New Service Request Logged',
        message: `${priority || 'Normal'} priority: "${title || 'Maintenance'}" at ${propertyName || 'Property'} Unit ${unitNumber || 'N/A'}`,
        role: 'Maintenance Staff',
        companyId,
        targetId: request.id,
        targetUrl: '/maintenance',
      });

      await createNotification({
        title: 'Request Received',
        message: `Your maintenance request "${title || 'Maintenance'}" has been logged successfully.`,
        role: 'Tenant',
        companyId,
        targetId: tenantId || req.user?.userId || (req.user as any)?.id,
        userId: req.user?.userId || (req.user as any)?.id,
        targetUrl: '/tenant/maintenance',
      });

      return sendSuccess({ res, statusCode: 201, data: { ...request, messages: [], requestNumber: `SR-${Date.now()}` } });
    } catch (error) {
      next(error);
    }
  }

  async update(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const id = req.params.id as string;
      const { newMessage, status, priority, assignedVendorId, assignedVendorName, assignedTechnician, estimatedCost, cost, scheduledDate, notes } = req.body;
      const companyId = req.user?.companyId;

      if (companyId) {
        const check = await prisma.serviceRequest.findFirst({
          where: { id, companyId },
        });
        if (!check) throw new Error('ServiceRequest not found.');
      }

      // Get current messages if adding a new one
      let messagesData: string | undefined;
      if (newMessage) {
        const current = await prisma.serviceRequest.findUnique({ where: { id } });
        let msgs: any[] = [];
        try { msgs = JSON.parse((current?.messages as string) || '[]'); } catch {}
        msgs.push({
          id: `msg-${Date.now()}`,
          senderName: newMessage.senderName,
          role: newMessage.role,
          text: newMessage.text,
          timestamp: new Date().toLocaleString(),
        });
        messagesData = JSON.stringify(msgs);
      }

      // Check if reassigning staff when already accepted or started
      const isReassigningVendor = assignedVendorId !== undefined || assignedVendorName !== undefined || assignedTechnician !== undefined;
      if (isReassigningVendor) {
        const currentReq = await prisma.serviceRequest.findUnique({ where: { id } });
        if (currentReq && currentReq.assignedVendorId && assignedVendorId && currentReq.assignedVendorId !== assignedVendorId) {
          const curStatus = (currentReq.status || '').toLowerCase();
          const isStartedOrAccepted = curStatus.includes('accept') || curStatus.includes('progress') || curStatus.includes('complete') || curStatus.includes('close');
          if (isStartedOrAccepted) {
            throw new Error('You cannot change the maintenance staff as the task has already been accepted or started.');
          }
        }
      }

      const request = await prisma.serviceRequest.update({
        where: { id },
        data: {
          ...(status && { status }),
          ...(priority && { priority }),
          ...(assignedVendorId !== undefined && { assignedVendorId }),
          ...(assignedVendorName !== undefined && { assignedVendorName }),
          ...(assignedTechnician !== undefined && { assignedTechnician }),
          ...(estimatedCost !== undefined && { estimatedCost: parseFloat(estimatedCost) }),
          ...(cost !== undefined && { cost: parseFloat(cost) }),
          ...(scheduledDate !== undefined && { scheduledDate }),
          ...(notes !== undefined && { notes }),
          ...(messagesData !== undefined && { messages: messagesData }),
        },
      });

      // Notify new Maintenance Staff if assigned or reassigned
      if (isReassigningVendor && request.assignedVendorId) {
        await createNotification({
          title: 'New Maintenance Task Assigned',
          message: `${request.priority || 'Normal'} priority: "${request.title}" at ${request.propertyName || 'Property'} (Unit ${request.unitNumber || 'N/A'})`,
          role: 'Maintenance Staff',
          companyId: request.companyId,
          targetId: request.id,
          targetUrl: '/staff/tasks',
        });
      }

      // Automatically generate Expense when Maintenance Service Request is marked Completed with a cost
      if (request.status === 'Completed' && request.cost && request.cost > 0) {
        const descSearch = `ID: ${request.id}`;
        const existingExpense = await prisma.expense.findFirst({
          where: {
            description: {
              contains: descSearch,
            },
          },
        });

        if (!existingExpense) {
          await prisma.$transaction(async (tx) => {
            const expense = await tx.expense.create({
              data: {
                category: 'Maintenance',
                amount: request.cost || 0,
                date: new Date(),
                description: `Maintenance Request: ${request.title} (ID: ${request.id})`,
              },
            });

            // 1. Debit Maintenance Expense account: e.g. "5010" or first Account of type "Expense"
            const expenseAccount = await tx.coAAccount.findFirst({
              where: request.companyId
                ? { companyId: request.companyId, OR: [{ accountCode: '5010' }, { type: 'Expense' }] }
                : { OR: [{ accountCode: '5010' }, { type: 'Expense' }] }
            });
            if (expenseAccount) {
              await tx.coAAccount.update({
                where: { id: expenseAccount.id },
                data: { balance: { increment: expense.amount } }
              });
            }

            // 2. Credit Checking Account: e.g. "1010" or first Account of type "Asset"
            const checkingAccount = await tx.coAAccount.findFirst({
              where: request.companyId
                ? { companyId: request.companyId, OR: [{ accountCode: '1010' }, { type: 'Asset' }] }
                : { OR: [{ accountCode: '1010' }, { type: 'Asset' }] }
            });
            if (checkingAccount) {
              await tx.coAAccount.update({
                where: { id: checkingAccount.id },
                data: { balance: { decrement: expense.amount } }
              });
            }
          });
        }
      }

      return sendSuccess({ res, data: {
        ...request,
        messages: (() => {
          try { return JSON.parse(request.messages as string); } catch { return []; }
        })(),
      }});
    } catch (error) {
      next(error);
    }
  }

  async remove(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const id = req.params.id as string;
      const companyId = req.user?.companyId;

      if (companyId) {
        const check = await prisma.serviceRequest.findFirst({
          where: { id, companyId },
        });
        if (!check) throw new Error('ServiceRequest not found.');
      }

      await prisma.serviceRequest.delete({ where: { id } });
      return sendSuccess({ res, data: { deleted: true } });
    } catch (error) {
      next(error);
    }
  }

  // --- AI INSTANT DIY TROUBLESHOOTING SUGGESTIONS ---
  async troubleshoot(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { title, description, category } = req.body;
      const textToAnalyze = `${title || ''} ${description || ''}`.trim();
      const openAiApiKey = process.env.OPENAI_API_KEY || '';

      let tips: string[] = [];
      let detectedCategory = category || 'General';
      let emergencyAlert = false;

      const lower = textToAnalyze.toLowerCase();
      if (lower.includes('leak') || lower.includes('water') || lower.includes('drip') || lower.includes('flood') || lower.includes('clog') || lower.includes('toilet') || lower.includes('sink')) {
        detectedCategory = 'Plumbing';
        if (lower.includes('flood') || lower.includes('burst') || lower.includes('ceiling')) {
          emergencyAlert = true;
        }
      } else if (lower.includes('ac') || lower.includes('hvac') || lower.includes('heat') || lower.includes('cold') || lower.includes('cooling') || lower.includes('thermostat')) {
        detectedCategory = 'HVAC';
      } else if (lower.includes('power') || lower.includes('light') || lower.includes('plug') || lower.includes('breaker') || lower.includes('outlet') || lower.includes('spark') || lower.includes('wire')) {
        detectedCategory = 'Electrical';
        if (lower.includes('spark') || lower.includes('smoke') || lower.includes('fire')) {
          emergencyAlert = true;
        }
      } else if (lower.includes('disposal') || lower.includes('dryer') || lower.includes('washer') || lower.includes('fridge') || lower.includes('refrigerator') || lower.includes('stove') || lower.includes('oven')) {
        detectedCategory = 'Appliance';
      }

      if (openAiApiKey && openAiApiKey !== 'your_openai_api_key_here' && openAiApiKey.trim().length > 10) {
        try {
          const aiResponse = await fetch('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${openAiApiKey.trim()}`,
            },
            body: JSON.stringify({
              model: process.env.OPENAI_MODEL || 'gpt-4o',
              messages: [
                {
                  role: 'system',
                  content: 'You are an expert home maintenance technician. A resident reported an issue. Provide 3 short, practical, safe DIY troubleshooting steps the resident can try right now before a contractor is dispatched. Output ONLY 3 bullet points, each under 18 words.',
                },
                { role: 'user', content: `Issue: ${textToAnalyze}` },
              ],
              temperature: 0.3,
              max_tokens: 250,
            }),
          });

          if (aiResponse.ok) {
            const aiJson: any = await aiResponse.json();
            const rawContent = aiJson.choices?.[0]?.message?.content?.trim() || '';
            tips = rawContent
              .split('\n')
              .map((line: string) => line.replace(/^[-*•\d.]+\s*/, '').trim())
              .filter((line: string) => line.length > 5);
          }
        } catch (e) {
          console.warn('[AI DIY Troubleshooting] OpenAI call failed, using rule engine:', e);
        }
      }

      // Rule-based fallback if OpenAI is unconfigured or failed
      if (tips.length === 0) {
        if (detectedCategory === 'Plumbing') {
          tips = [
            'Locate shutoff valve under sink or toilet and turn clockwise to stop active water flow.',
            'For clogged drains or toilets, use a plunger firmly with 5-10 smooth plunges.',
            'Place a bucket or towels underneath to catch drips while waiting for technician.',
          ];
        } else if (detectedCategory === 'HVAC') {
          tips = [
            'Check thermostat settings: ensure mode is set to COOL/HEAT and batteries are fresh.',
            'Verify HVAC return vent filter is clean and not blocked by dust or furniture.',
            'Inspect main electrical panel to see if the AC/Heat circuit breaker tripped.',
          ];
        } else if (detectedCategory === 'Electrical') {
          tips = [
            'Press the red/TEST & RESET button on GFCI wall outlets (commonly in kitchens/baths).',
            'Check main circuit breaker panel for any switches flipped to the middle or OFF position.',
            'Unplug high-draw appliances from the circuit to test if breaker is overloaded.',
          ];
        } else if (detectedCategory === 'Appliance') {
          tips = [
            'Garbage disposal: press the small red RESET button located underneath the disposal body under sink.',
            'Dryer: clean lint trap filter thoroughly and inspect rear exhaust duct connection.',
            'Unplug appliance for 60 seconds to reset internal electronic control boards.',
          ];
        } else {
          tips = [
            'Check for any loose screws, obstructions, or debris blocking hinges/tracks.',
            'Ensure power cords or switches nearby are securely plugged in.',
            'Take a clear photo/video of the issue to attach to your ticket for faster service.',
          ];
        }
      }

      return sendSuccess({
        res,
        data: {
          tips,
          category: detectedCategory,
          emergencyAlert,
          suggestionTitle: `Instant DIY Troubleshooting Tips for ${detectedCategory}`,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  // --- AI AUTO VENDOR ASSIGNMENT ---
  async autoAssign(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { title, description, category } = req.body;
      const companyId = req.user?.companyId;

      let vendors = companyId
        ? await prisma.vendor.findMany({ where: { companyId } })
        : await prisma.vendor.findMany();

      if (vendors.length === 0) {
        return sendSuccess({
          res,
          data: {
            recommendedVendor: null,
          },
        });
      }

      const reqCategory = (category || 'General').toLowerCase();
      const textToAnalyze = `${title || ''} ${description || ''}`.toLowerCase();

      const scoredVendors = vendors.map((v) => {
        let matchScore = 70;
        const serviceTypeLower = (v.serviceType || '').toLowerCase();

        if (serviceTypeLower.includes(reqCategory) || reqCategory.includes(serviceTypeLower)) {
          matchScore += 20;
        }

        if (textToAnalyze.includes('leak') || textToAnalyze.includes('pipe') || textToAnalyze.includes('toilet') || textToAnalyze.includes('sink')) {
          if (serviceTypeLower.includes('plumbing')) matchScore += 15;
        } else if (textToAnalyze.includes('ac') || textToAnalyze.includes('hvac') || textToAnalyze.includes('heat') || textToAnalyze.includes('cooling')) {
          if (serviceTypeLower.includes('hvac') || serviceTypeLower.includes('air')) matchScore += 15;
        } else if (textToAnalyze.includes('power') || textToAnalyze.includes('light') || textToAnalyze.includes('wire') || textToAnalyze.includes('outlet')) {
          if (serviceTypeLower.includes('electric')) matchScore += 15;
        }

        matchScore += Math.round((v.rating || 4.5) * 2);
        matchScore = Math.min(99, Math.max(75, matchScore));

        return {
          vendorId: v.id,
          vendorName: v.companyName,
          contactName: v.contactName,
          email: v.email,
          phone: v.phone,
          serviceType: v.serviceType,
          rating: v.rating,
          matchScore,
          suggestedTechnician: `${v.contactName} (Lead Specialist)`,
          reasoning: `${v.companyName} is a top-rated ${v.serviceType} contractor with a ${v.rating}★ rating, ideal for resolving ${category || 'general'} maintenance tickets.`,
        };
      });

      scoredVendors.sort((a, b) => b.matchScore - a.matchScore);
      const bestVendor = scoredVendors[0] || null;

      return sendSuccess({
        res,
        data: {
          recommendedVendor: bestVendor,
          allMatches: scoredVendors,
        },
      });
    } catch (error) {
      next(error);
    }
  }
}

export const serviceRequestController = new ServiceRequestController();
