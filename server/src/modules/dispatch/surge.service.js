import { prisma } from '../../config/prisma.js';
import { env } from '../../config/env.js';

export function calculateSurgeMultiplier({
  readyBacklog,
  availableRiders,
  thresholdRatio = env.surgeThresholdRatio,
  sensitivity = env.surgeSensitivity,
  maxMultiplier = env.surgeMaxMultiplier,
}) {
  const safeBacklog = Math.max(0, Number(readyBacklog) || 0);
  const safeRiders = Math.max(1, Number(availableRiders) || 0);
  const demandRatio = safeBacklog / safeRiders;

  if (demandRatio <= thresholdRatio) {
    return { demandRatio: Number(demandRatio.toFixed(3)), surgeMultiplier: 1 };
  }

  const raw = 1 + sensitivity * (demandRatio - thresholdRatio);
  const clamped = Math.min(maxMultiplier, Math.max(1, raw));

  return {
    demandRatio: Number(demandRatio.toFixed(3)),
    surgeMultiplier: Number(clamped.toFixed(3)),
  };
}

export async function computeDemandSnapshot({ db = prisma, nowMs = Date.now() } = {}) {
  const cutoff = new Date(nowMs - env.riderOfflineSeconds * 1000);

  const [readyBacklog, availableRiders] = await Promise.all([
    db.order.count({
      where: {
        status: 'READY',
        assignments: { none: { status: { in: ['ASSIGNED', 'PICKED_UP'] } } },
      },
    }),
    db.rider.count({
      where: {
        status: 'AVAILABLE',
        lastLocationAt: { gte: cutoff },
        user: { isActive: true },
      },
    }),
  ]);

  const { demandRatio, surgeMultiplier } = calculateSurgeMultiplier({
    readyBacklog,
    availableRiders,
  });

  return { readyBacklog, availableRiders, demandRatio, surgeMultiplier };
}

export function scoreRiderForDispatch(candidate, surgeMultiplier = 1) {
  const distanceMeters = Math.max(0, candidate.distanceMeters ?? 0);
  const capacity = Math.max(1, candidate.capacity ?? 1);
  const activeLoad = Math.max(0, Math.min(capacity, candidate.activeLoad ?? 0));
  const availableSlots = candidate.availableSlots ?? capacity - activeLoad;

  const distanceScore = 1 / (1 + distanceMeters / 1000);
  const availabilityScore = availableSlots / capacity;
  const workloadPenalty = activeLoad / capacity;

  const surgeWeight = Math.min(0.35, 0.15 * Math.max(1, surgeMultiplier));
  const distanceWeight = 1 - surgeWeight;
  const rawScore =
    distanceWeight * distanceScore + surgeWeight * (availabilityScore - 0.5 * workloadPenalty);

  return Number(rawScore.toFixed(6));
}

export function rankEligibleRidersWithSurge(candidates, surgeMultiplier = 1) {
  return candidates
    .map((candidate) => ({
      ...candidate,
      rankingScore: scoreRiderForDispatch(candidate, surgeMultiplier),
      surgeMultiplier,
    }))
    .sort((a, b) => {
      if (b.rankingScore !== a.rankingScore) {
        return b.rankingScore - a.rankingScore;
      }
      if (a.distanceMeters !== b.distanceMeters) {
        return a.distanceMeters - b.distanceMeters;
      }
      return a.riderId.localeCompare(b.riderId);
    });
}
