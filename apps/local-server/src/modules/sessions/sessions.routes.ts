import { Router, type Request, type Response } from 'express';
import { getPrismaClient, type Prisma } from '@parking/database';
import { PERMISSIONS, calculateParkingFee, type RateSnapshot } from '@parking/shared';
import { requireAuth, requireDevice, requirePermission } from '../../middleware/auth.js';
import { performVehicleEntry, performVehicleExit } from './sessions.service.js';
import { formatVehicleResponse } from '../vehicles/vehicles.routes.js';
import { paramStr } from '../../middleware/errorHandler.js';

export const sessionsRouter = Router();
sessionsRouter.use(requireDevice, requireAuth);

sessionsRouter.get('/', requirePermission(PERMISSIONS.VEHICLE_READ), async (req: Request, res: Response, next) => {
  try {
    const prisma = getPrismaClient();
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const page = Math.max(1, Number(req.query.page ?? 1));
    const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize ?? 20)));

    const where: Prisma.ParkingSessionWhereInput = { deletedAt: null };
    if (status && ['PARKED', 'EXITED', 'CANCELLED'].includes(status)) {
      where.parkingStatus = status as 'PARKED' | 'EXITED' | 'CANCELLED';
    }
    if (q) {
      where.OR = [
        { sessionCode: { contains: q, mode: 'insensitive' } },
        { vehicle: { registrationNumber: { contains: q.toUpperCase(), mode: 'insensitive' } } },
        { vehicle: { owner: { fullName: { contains: q, mode: 'insensitive' } } } },
        { slot: { slotNumber: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const [total, sessions] = await Promise.all([
      prisma.parkingSession.count({ where }),
      prisma.parkingSession.findMany({
        where,
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: { entryTime: 'desc' },
        include: {
          vehicle: { include: { owner: true } },
          slot: true,
          qrIdentifier: true,
          payments: { include: { transactions: { orderBy: { recordedAt: 'desc' } } } },
        },
      }),
    ]);

    const canSeeFullPii = req.auth!.role !== 'SECURITY_STAFF';
    const now = new Date();

    res.json({
      items: sessions.map((s) => {
        const snapshot = s.rateSnapshot as unknown as RateSnapshot;
        const liveFee =
          s.parkingStatus === 'PARKED'
            ? calculateParkingFee(s.entryTime, now, snapshot)
            : {
                durationMinutes: s.durationMinutes ?? 0,
                calculatedFee: Number(s.calculatedFee),
              };
        return {
          ...s,
          calculatedFee: Number(s.calculatedFee),
          discountAmount: Number(s.discountAmount),
          finalAmount: Number(s.finalAmount),
          liveEstimate: liveFee,
          vehicle: formatVehicleResponse(s.vehicle, canSeeFullPii),
        };
      }),
      pagination: {
        page,
        pageSize,
        total,
        totalPages: Math.ceil(total / pageSize),
      },
    });
  } catch (err) {
    next(err);
  }
});

sessionsRouter.post('/entry', requirePermission(PERMISSIONS.SESSION_ENTRY), async (req: Request, res: Response, next) => {
  try {
    const result = await performVehicleEntry(req.body, {
      userId: req.auth!.userId,
      deviceId: req.auth!.deviceId,
      ipAddress: req.ip,
    });
    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (err) {
    next(err);
  }
});

sessionsRouter.post('/:id/exit', requirePermission(PERMISSIONS.SESSION_EXIT), async (req: Request, res: Response, next) => {
  try {
    const result = await performVehicleExit(paramStr(req, 'id'), req.body, {
      userId: req.auth!.userId,
      deviceId: req.auth!.deviceId,
      ipAddress: req.ip,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});
