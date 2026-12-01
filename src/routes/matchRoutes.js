const express = require('express');
const { nanoid } = require('nanoid');
const Match = require('../models/Match');
const DeliveryEvent = require('../models/DeliveryEvent');
const { generateToken, hashToken, verifyToken } = require('../utils/generateToken');
const { generateIdempotencyKey } = require('../utils/idempotency');
const ScoringEngine = require('../services/scoringEngine');
const authMiddleware = require('../middleware/auth');
const { mutationLimiter, readLimiter } = require('../middleware/rateLimiter');

const router = express.Router();
const scoringEngine = new ScoringEngine();

// Allowed overs formats
const ALLOWED_OVERS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 20, 25, 30, 50];

// ─── helpers ──────────────────────────────────────────────────────────────────

/** Broadcast updated match state to everyone in the match room */
function broadcastMatchUpdate(req, match) {
  try {
    const io = req.app.get('io');
    if (io) {
      io.to(`match:${match.publicId}`).emit('scoreUpdate', match.toPublicJSON());
    }
  } catch (_) {
    // Non-fatal; viewers just won't get the push
  }
}

/** Resolve active innings object for LIVE or SUPER_OVER match states */
function getActiveInnings(match) {
  if (match.status === 'SUPER_OVER') {
    const soIndex = match.currentInnings - 1;
    if (match.superOvers && match.superOvers.length > soIndex) {
      return match.superOvers[soIndex];
    }
    if (match.currentInnings === 1 && match.superOver1) return match.superOver1;
    if (match.currentInnings === 2 && match.superOver2) return match.superOver2;
    return null;
  }
  return match.currentInnings === 1 ? match.innings1 : match.innings2;
}

// ─── routes ───────────────────────────────────────────────────────────────────

/**
 * POST /api/matches
 * Create a new match
 */
router.post('/', readLimiter, async (req, res, next) => {
  try {
    const { team1, team2, oversPerInnings, venue, date, tournamentId } = req.body;

    if (!team1 || !team2 || oversPerInnings === undefined) {
      return res.status(400).json({ error: 'Team names and overs per innings are required' });
    }

    const overs = Number(oversPerInnings);
    if (!Number.isInteger(overs) || overs < 1 || overs > 100) {
      return res.status(400).json({
        error: 'Invalid overs format',
        message: 'Overs must be a whole number between 1 and 100',
      });
    }

    const publicId = nanoid(10);
    const scorerToken = generateToken();
    const scorerTokenHash = hashToken(scorerToken);

    const match = new Match({
      publicId,
      tournamentId: tournamentId || null,
      team1: {
        teamId: null,
        teamName: team1.name || team1,
        players: team1.players || [],
      },
      team2: {
        teamId: null,
        teamName: team2.name || team2,
        players: team2.players || [],
      },
      oversPerInnings: parseInt(oversPerInnings, 10),
      venue: venue || null,
      date: date || null,
      status: 'CREATED',
      tossDetails: {},
      currentInnings: 1,
      innings1: {
        battingTeamId: null,
        bowlingTeamId: null,
        battingTeamName: team1.name || team1,
        bowlingTeamName: team2.name || team2,
        total: 0,
        wickets: 0,
        legalBalls: 0,
        extras: { wides: 0, noBalls: 0, byes: 0, legByes: 0, penalty: 0 },
        overs: '0.0',
        status: 'NOT_STARTED',
        batters: [],
        bowlers: [],
        activeStrikerId: null,
        activeNonStrikerId: null,
        activeBowlerId: null,
        lastBallSummary: [],
      },
      innings2: {
        battingTeamId: null,
        bowlingTeamId: null,
        battingTeamName: team2.name || team2,
        bowlingTeamName: team1.name || team1,
        total: 0,
        wickets: 0,
        legalBalls: 0,
        extras: { wides: 0, noBalls: 0, byes: 0, legByes: 0, penalty: 0 },
        overs: '0.0',
        status: 'NOT_STARTED',
        batters: [],
        bowlers: [],
        activeStrikerId: null,
        activeNonStrikerId: null,
        activeBowlerId: null,
        lastBallSummary: [],
      },
      result: { winner: null, resultText: null, margin: null, marginType: null },
      scorerTokenHash,
    });

    await match.save();

    res.status(201).json({
      match: match.toPublicJSON(),
      scorerToken,
      publicUrl: `/match/${publicId}`,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/matches
 * List matches with filters
 */
router.get('/', readLimiter, async (req, res, next) => {
  try {
    const { status, tournamentId } = req.query;
    const filter = {};

    if (status) filter.status = status;
    if (tournamentId) filter.tournamentId = tournamentId;

    const matches = await Match.find(filter).sort({ createdAt: -1 });
    res.json(matches.map(m => m.toPublicJSON()));
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/matches/:matchId
 * Get match by public ID
 */
router.get('/:matchId', readLimiter, async (req, res, next) => {
  try {
    const match = await Match.findOne({ publicId: req.params.matchId });
    if (!match) return res.status(404).json({ error: 'Match not found' });

    res.json(match.toPublicJSON());
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/matches/:matchId/setup
 * Setup match with toss and opening batters
 */
router.post('/:matchId/setup', mutationLimiter, authMiddleware, async (req, res, next) => {
  try {
    const match = await Match.findOne({ publicId: req.params.matchId });
    if (!match) return res.status(404).json({ error: 'Match not found' });

    if (!verifyToken(req.scorerToken, match.scorerTokenHash)) {
      return res.status(401).json({ error: 'Invalid scorer token' });
    }

    const { tossDetails, openingBatters, bowler } = req.body;

    if (!tossDetails || !tossDetails.tossWonBy || !tossDetails.electedTo) {
      return res.status(400).json({ error: 'Toss details required' });
    }

    match.tossDetails = {
      tossWonBy: tossDetails.tossWonBy,
      electedTo: tossDetails.electedTo,
      battingFirst: tossDetails.battingFirst || null,
      bowlingFirst: tossDetails.bowlingFirst || null,
    };

    if (openingBatters && openingBatters.length === 2) {
      const striker = openingBatters[0];
      const nonStriker = openingBatters[1];

      const strikerId = typeof striker === 'string' ? striker : striker.playerId;
      const strikerName = typeof striker === 'string' ? striker : (striker.displayName || striker.playerId);

      const nonStrikerId = typeof nonStriker === 'string' ? nonStriker : nonStriker.playerId;
      const nonStrikerName = typeof nonStriker === 'string' ? nonStriker : (nonStriker.displayName || nonStriker.playerId);

      match.innings1.activeStrikerId = strikerId;
      match.innings1.activeNonStrikerId = nonStrikerId;

      match.innings1.batters = [
        { playerId: strikerId, displayName: strikerName, runs: 0, ballsFaced: 0, fours: 0, sixes: 0, isOut: false },
        { playerId: nonStrikerId, displayName: nonStrikerName, runs: 0, ballsFaced: 0, fours: 0, sixes: 0, isOut: false },
      ];
    }

    if (bowler) {
      const bowlerPlayerId = typeof bowler === 'string' ? bowler : bowler.playerId;
      const bowlerDisplayName = typeof bowler === 'string' ? bowler : (bowler.displayName || bowler.playerId);

      match.innings1.activeBowlerId = bowlerPlayerId;
      match.innings1.bowlers = [
        { playerId: bowlerPlayerId, displayName: bowlerDisplayName, legalBallsBowled: 0, oversBowled: '0', maidens: 0, runsConceded: 0, wickets: 0, widesBowled: 0, noBallsBowled: 0 },
      ];
    }

    match.status = 'SETUP';
    match.innings1.status = 'NOT_STARTED';

    await match.save();

    res.json(match.toPublicJSON());
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/matches/:matchId/start
 * Start match (transition to LIVE)
 */
router.post('/:matchId/start', mutationLimiter, authMiddleware, async (req, res, next) => {
  try {
    const match = await Match.findOne({ publicId: req.params.matchId });
    if (!match) return res.status(404).json({ error: 'Match not found' });

    if (!verifyToken(req.scorerToken, match.scorerTokenHash)) {
      return res.status(401).json({ error: 'Invalid scorer token' });
    }

    if (match.status !== 'SETUP') {
      return res.status(400).json({ error: 'Match must be in SETUP state to start' });
    }

    if (!match.innings1.activeStrikerId || !match.innings1.activeBowlerId) {
      return res.status(400).json({ error: 'Opening batters and bowler must be set' });
    }

    match.status = 'LIVE';
    match.innings1.status = 'IN_PROGRESS';

    await match.save();

    broadcastMatchUpdate(req, match);

    res.json(match.toPublicJSON());
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/matches/:matchId/deliveries
 * Record a delivery
 */
router.post('/:matchId/deliveries', mutationLimiter, authMiddleware, async (req, res, next) => {
  try {
    const match = await Match.findOne({ publicId: req.params.matchId });
    if (!match) return res.status(404).json({ error: 'Match not found' });

    if (!verifyToken(req.scorerToken, match.scorerTokenHash)) {
      return res.status(401).json({ error: 'Invalid scorer token' });
    }

    if (match.status !== 'LIVE' && match.status !== 'SUPER_OVER') {
      return res.status(400).json({ error: 'Match is not in a scorable state' });
    }

    const deliveryData = req.body;
    const idempotencyKey = deliveryData.idempotencyKey || generateIdempotencyKey();

    const existingDelivery = await DeliveryEvent.findOne({ idempotencyKey });
    if (existingDelivery) {
      return res.status(409).json({ error: 'Delivery with this idempotency key already exists' });
    }

    const currentInnings = getActiveInnings(match);
    const inningsNumber = match.currentInnings;
    let maxWickets = 2;
    let oversLimit = 6;

    if (match.status !== 'SUPER_OVER') {
      oversLimit = match.oversPerInnings > 0 ? match.oversPerInnings * 6 : Infinity;
      const battingTeamSize = match.currentInnings === 1
        ? (match.team1?.players?.length || 11)
        : (match.team2?.players?.length || 11);
      maxWickets = battingTeamSize - 1;
    }

    if (!currentInnings) {
      return res.status(400).json({ error: 'Current innings not initialized' });
    }

    // Always use authoritative server state for striker/non-striker/bowler
    // so stale client-side rotation state cannot overwrite the active batter on ball 1 of a new over
    const strikerId = currentInnings.activeStrikerId;
    const nonStrikerId = currentInnings.activeNonStrikerId;
    const bowlerId = currentInnings.activeBowlerId;

    if (!strikerId || !nonStrikerId || !bowlerId) {
      return res.status(400).json({
        error: 'strikerId, nonStrikerId and bowlerId are required. Call /setup first.',
      });
    }

    const inningsSequence = (await DeliveryEvent.countDocuments({
      matchId: match._id,
      inningsNumber,
    })) + 1;

    const isLegalDelivery = scoringEngine.isLegalDelivery(deliveryData);

    const deliveryEvent = new DeliveryEvent({
      matchId: match._id,
      inningsNumber,
      sequence: inningsSequence,
      strikerId,
      nonStrikerId,
      bowlerId,
      runsOffBat: deliveryData.runsOffBat || 0,
      extraType: deliveryData.extraType || null,
      extraRuns: deliveryData.extraRuns || 0,
      isWicket: deliveryData.isWicket || false,
      wicket: deliveryData.wicket || null,
      isLegalDelivery,
      idempotencyKey,
    });

    await deliveryEvent.save();

    const oversForScoring = match.status === 'SUPER_OVER' ? 1 : match.oversPerInnings;
    scoringEngine.applyDelivery(currentInnings, deliveryEvent, oversForScoring);

    // ── Innings completion checks ───────────────────────────────────────────
    let inningsJustCompleted = false;

    if (oversLimit !== Infinity && currentInnings.legalBalls >= oversLimit) {
      currentInnings.status = 'COMPLETED';
      inningsJustCompleted = true;
    }

    if (currentInnings.wickets >= maxWickets) {
      currentInnings.status = 'COMPLETED';
      inningsJustCompleted = true;
    }

    if (match.status === 'SUPER_OVER' && match.currentInnings === 2 && currentInnings.target != null && currentInnings.total >= currentInnings.target) {
      currentInnings.status = 'COMPLETED';
      inningsJustCompleted = true;
      match.status = 'COMPLETED';
      const winnerTeam = match.superOver2?.battingTeamName || match.innings2?.battingTeamName || match.team2?.teamName;
      const wktsRemaining = maxWickets - (match.superOver2?.wickets || 0);
      match.result = {
        winner: winnerTeam,
        resultText: `${winnerTeam} won by ${wktsRemaining} wicket${wktsRemaining !== 1 ? 's' : ''} in Super Over`,
        margin: wktsRemaining,
        marginType: 'wickets',
      };
      match.result.manOfTheMatch = scoringEngine.calculateManOfTheMatch(match);
    } else if (match.status === 'LIVE' && match.currentInnings === 2 && currentInnings.target != null && currentInnings.total >= currentInnings.target) {
      currentInnings.status = 'COMPLETED';
      inningsJustCompleted = true;
      match.status = 'COMPLETED';
      if (!match.result.winner) {
        const wktsRemaining = maxWickets - (match.innings2.wickets || 0);
        match.result = {
          winner: match.innings2.battingTeamName || match.team2.teamName,
          resultText: `${match.innings2.battingTeamName || match.team2.teamName} won by ${wktsRemaining} wicket${wktsRemaining !== 1 ? 's' : ''}`,
          margin: wktsRemaining,
          marginType: 'wickets',
        };
      }
      match.result.manOfTheMatch = scoringEngine.calculateManOfTheMatch(match);
    }

    if (match.status === 'SUPER_OVER') {
      const soIndex = match.currentInnings - 1;
      const currentSO = match.superOvers && match.superOvers.length > soIndex
        ? match.superOvers[soIndex]
        : (match.currentInnings === 1 ? match.superOver1 : match.superOver2);

      if (match.currentInnings === 1 && inningsJustCompleted) {
        const nextSO = match.superOvers && match.superOvers.length > 1
          ? match.superOvers[1]
          : match.superOver2;

        if (nextSO) {
          match.currentInnings = 2;
          nextSO.target = currentSO.total + 1;
          nextSO.status = 'IN_PROGRESS';
          match.status = 'SUPER_OVER';
        }
      } else if (match.currentInnings > 1 && inningsJustCompleted && match.status !== 'COMPLETED') {
        const firstSO = match.superOvers && match.superOvers.length > 0
          ? match.superOvers[0]
          : match.superOver1;
        const secondSO = match.superOvers && match.superOvers.length > 1
          ? match.superOvers[1]
          : match.superOver2;

        const margin = (firstSO?.total || 0) - (secondSO?.total || 0);

        if (margin === 0) {
          match.status = 'TIED';
          match.result = {
            winner: null,
            resultText: 'Super Over Tied! Another Super Over needed.',
            margin: 0,
            marginType: null,
          };
        } else {
          match.status = 'COMPLETED';
          const winnerTeam = margin > 0
            ? (firstSO?.battingTeamName || match.innings2?.battingTeamName || match.team2?.teamName)
            : (secondSO?.battingTeamName || match.innings1?.battingTeamName || match.team1?.teamName);
          match.result = {
            winner: winnerTeam,
            resultText: `${winnerTeam} won by ${Math.abs(margin)} run${Math.abs(margin) !== 1 ? 's' : ''} in Super Over`,
            margin: Math.abs(margin),
            marginType: 'runs',
          };
        }
      }
    } else if (match.status === 'LIVE') {
      if (match.currentInnings === 1 && inningsJustCompleted && match.status === 'LIVE') {
        match.status = 'INNINGS_BREAK';
        match.innings2.target = match.innings1.total + 1;
      }

      if (match.currentInnings === 2 && inningsJustCompleted && match.status !== 'COMPLETED') {
        const margin = match.innings1.total - (match.innings2.total || 0);

        if (margin === 0) {
          match.status = 'TIED';
          match.result = {
            winner: null,
            resultText: 'Match Tied!',
            margin: 0,
            marginType: null,
          };
        } else {
          match.status = 'COMPLETED';
          match.result = {
            winner: match.innings1.battingTeamName || match.team1.teamName,
            resultText: `${match.innings1.battingTeamName || match.team1.teamName} won by ${margin} run${margin !== 1 ? 's' : ''}`,
            margin,
            marginType: 'runs',
          };
        }
      }
    }

    if (match.status === 'SUPER_OVER') {
      match.markModified('superOvers');
      if (match.currentInnings === 1) {
        match.markModified('superOver1');
      } else {
        match.markModified('superOver2');
      }
    } else {
      match.markModified('innings1');
      match.markModified('innings2');
    }
    await match.save();

    broadcastMatchUpdate(req, match);

    res.json({ match: match.toPublicJSON(), deliveryEvent });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({ error: 'Duplicate delivery' });
    }
    next(error);
  }
});

/**
 * POST /api/matches/:matchId/undo
 * Undo last delivery — deletes it then replays the rest to rebuild innings state
 */
router.post('/:matchId/undo', mutationLimiter, authMiddleware, async (req, res, next) => {
  try {
    const match = await Match.findOne({ publicId: req.params.matchId });
    if (!match) return res.status(404).json({ error: 'Match not found' });

    if (!verifyToken(req.scorerToken, match.scorerTokenHash)) {
      return res.status(401).json({ error: 'Invalid scorer token' });
    }

    if (match.status !== 'LIVE' && match.status !== 'SUPER_OVER') {
      return res.status(400).json({ error: 'Match is not in a scorable state' });
    }

    const currentInnings = getActiveInnings(match);
    const inningsNumber = match.currentInnings;
    let oversLimit = 6;
    let maxWickets = 2;

    if (match.status !== 'SUPER_OVER') {
      oversLimit = match.oversPerInnings > 0 ? match.oversPerInnings * 6 : Infinity;
      const battingTeamSize = match.currentInnings === 1
        ? (match.team1?.players?.length || 11)
        : (match.team2?.players?.length || 11);
      maxWickets = battingTeamSize - 1;
    }

    if (!currentInnings) {
      return res.status(400).json({ error: 'Current innings not initialized' });
    }

    const lastDelivery = await DeliveryEvent.findOne({
      matchId: match._id,
      inningsNumber,
    }).sort({ sequence: -1 });

    if (!lastDelivery) {
      return res.status(400).json({ error: 'No deliveries to undo' });
    }

    await DeliveryEvent.deleteOne({ _id: lastDelivery._id });

    // Pass currentInnings explicitly so Super Over undos also recalculate accurately
    await scoringEngine.recalculateInnings(match, inningsNumber, currentInnings);

    if (currentInnings.status === 'COMPLETED') {
      const oversNotDone = oversLimit === Infinity || currentInnings.legalBalls < oversLimit;
      const wicketsNotOut = currentInnings.wickets < maxWickets;
      const targetNotReached = (match.status === 'LIVE' && match.currentInnings === 1) ||
        (match.status === 'LIVE' && match.currentInnings === 2 && (!currentInnings.target || currentInnings.total < currentInnings.target)) ||
        (match.status === 'SUPER_OVER' && match.currentInnings === 2 && (!currentInnings.target || currentInnings.total < currentInnings.target));
      if (oversNotDone && wicketsNotOut && targetNotReached) {
        currentInnings.status = 'IN_PROGRESS';
      }
    }

    if (match.status === 'SUPER_OVER') {
      match.markModified('superOvers');
      if (match.currentInnings === 1) {
        match.markModified('superOver1');
      } else {
        match.markModified('superOver2');
      }
    } else {
      match.markModified('innings1');
      match.markModified('innings2');
    }
    await match.save();

    broadcastMatchUpdate(req, match);

    res.json({ message: 'Delivery undone', match: match.toPublicJSON() });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/matches/:matchId/select-batter
 * Select new batter after wicket
 */
router.post('/:matchId/select-batter', mutationLimiter, authMiddleware, async (req, res, next) => {
  try {
    const match = await Match.findOne({ publicId: req.params.matchId });
    if (!match) return res.status(404).json({ error: 'Match not found' });

    if (!verifyToken(req.scorerToken, match.scorerTokenHash)) {
      return res.status(401).json({ error: 'Invalid scorer token' });
    }

    const { playerId, displayName } = req.body;
    const currentInnings = getActiveInnings(match);

    if (!currentInnings) {
      return res.status(400).json({ error: 'Current innings not initialized' });
    }

    const existing = currentInnings.batters.find(b => b.playerId === playerId);
    if (!existing) {
      currentInnings.batters.push({
        playerId,
        displayName: displayName || playerId,
        runs: 0,
        ballsFaced: 0,
        fours: 0,
        sixes: 0,
        isOut: false,
      });
    }

    // Fill whichever crease slot was vacated by the wicket (the slot that is null)
    // If both are filled (shouldn't happen after wicket), prefer non-striker
    if (!currentInnings.activeStrikerId) {
      currentInnings.activeStrikerId = playerId;
    } else if (!currentInnings.activeNonStrikerId) {
      currentInnings.activeNonStrikerId = playerId;
    } else {
      // Both filled - fallback to non-striker (should not happen if wicket logic is correct)
      currentInnings.activeNonStrikerId = playerId;
    }
    currentInnings.needNewBatter = false;

    if (match.status === 'SUPER_OVER') {
      match.markModified('superOvers');
      if (match.currentInnings === 1) {
        match.markModified('superOver1');
      } else {
        match.markModified('superOver2');
      }
    } else {
      match.markModified('innings1');
      match.markModified('innings2');
    }
    await match.save();

    broadcastMatchUpdate(req, match);

    res.json(match.toPublicJSON());
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/matches/:matchId/change-bowler
 * Change bowler (required at start of every new over)
 */
router.post('/:matchId/change-bowler', mutationLimiter, authMiddleware, async (req, res, next) => {
  try {
    const match = await Match.findOne({ publicId: req.params.matchId });
    if (!match) return res.status(404).json({ error: 'Match not found' });

    if (!verifyToken(req.scorerToken, match.scorerTokenHash)) {
      return res.status(401).json({ error: 'Invalid scorer token' });
    }

    const { playerId, displayName } = req.body;
    const currentInnings = getActiveInnings(match);

    if (!currentInnings) {
      return res.status(400).json({ error: 'Current innings not initialized' });
    }

    currentInnings.activeBowlerId = playerId;

    const bowlerExists = currentInnings.bowlers.some(b => b.playerId === playerId);
    if (!bowlerExists) {
      currentInnings.bowlers.push({
        playerId,
        displayName: displayName || playerId,
        legalBallsBowled: 0,
        oversBowled: '0',
        maidens: 0,
        runsConceded: 0,
        wickets: 0,
        widesBowled: 0,
        noBallsBowled: 0,
      });
    }

    currentInnings.needNewBowler = false;

    if (match.status === 'SUPER_OVER') {
      match.markModified('superOvers');
      if (match.currentInnings === 1) {
        match.markModified('superOver1');
      } else {
        match.markModified('superOver2');
      }
    } else {
      match.markModified('innings1');
      match.markModified('innings2');
    }
    await match.save();

    broadcastMatchUpdate(req, match);

    res.json(match.toPublicJSON());
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/matches/:matchId/start-innings
 * Start innings 2 (chase)
 */
router.post('/:matchId/start-innings', mutationLimiter, authMiddleware, async (req, res, next) => {
  try {
    const match = await Match.findOne({ publicId: req.params.matchId });
    if (!match) return res.status(404).json({ error: 'Match not found' });

    if (!verifyToken(req.scorerToken, match.scorerTokenHash)) {
      return res.status(401).json({ error: 'Invalid scorer token' });
    }

    if (match.innings1.status !== 'COMPLETED' && match.status !== 'INNINGS_BREAK') {
      return res.status(400).json({ error: 'Innings 1 must be completed first' });
    }

    const { openingBatters, bowler } = req.body;

    const firstInningsBattingTeam = match.innings1.battingTeamName;
    const isTeam1BattingFirst = firstInningsBattingTeam === match.team1?.teamName;

    const battingTeam = isTeam1BattingFirst ? match.team2 : match.team1;
    const bowlingTeam = isTeam1BattingFirst ? match.team1 : match.team2;

    match.currentInnings = 2;
    match.status = 'LIVE';
    match.innings2.battingTeamId = battingTeam.teamId;
    match.innings2.bowlingTeamId = bowlingTeam.teamId;
    match.innings2.battingTeamName = battingTeam.teamName;
    match.innings2.bowlingTeamName = bowlingTeam.teamName;
    match.innings2.target = match.innings1.total + 1;
    match.innings2.status = 'IN_PROGRESS';

    if (openingBatters && openingBatters.length === 2) {
      const s0 = openingBatters[0];
      const s1 = openingBatters[1];

      const strikerId = typeof s0 === 'string' ? s0 : s0.playerId;
      const strikerName = typeof s0 === 'string' ? s0 : (s0.displayName || s0.playerId);

      const nonStrikerId = typeof s1 === 'string' ? s1 : s1.playerId;
      const nonStrikerName = typeof s1 === 'string' ? s1 : (s1.displayName || s1.playerId);

      match.innings2.activeStrikerId = strikerId;
      match.innings2.activeNonStrikerId = nonStrikerId;
      match.innings2.batters = [
        { playerId: strikerId, displayName: strikerName, runs: 0, ballsFaced: 0, fours: 0, sixes: 0, isOut: false },
        { playerId: nonStrikerId, displayName: nonStrikerName, runs: 0, ballsFaced: 0, fours: 0, sixes: 0, isOut: false },
      ];
    }

    if (bowler) {
      const bowlerPlayerId = typeof bowler === 'string' ? bowler : bowler.playerId;
      const bowlerDisplayName = typeof bowler === 'string' ? bowler : (bowler.displayName || bowler.playerId);

      match.innings2.activeBowlerId = bowlerPlayerId;
      match.innings2.bowlers = [
        { playerId: bowlerPlayerId, displayName: bowlerDisplayName, legalBallsBowled: 0, oversBowled: '0', maidens: 0, runsConceded: 0, wickets: 0, widesBowled: 0, noBallsBowled: 0 },
      ];
    }

    match.markModified('innings2');
    await match.save();

    broadcastMatchUpdate(req, match);

    res.json(match.toPublicJSON());
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/matches/:matchId/start-super-over
 * Start super over for tied match (supports multiple Super Overs)
 */
router.post('/:matchId/start-super-over', mutationLimiter, authMiddleware, async (req, res, next) => {
  try {
    const match = await Match.findOne({ publicId: req.params.matchId });
    if (!match) return res.status(404).json({ error: 'Match not found' });

    if (!verifyToken(req.scorerToken, match.scorerTokenHash)) {
      return res.status(401).json({ error: 'Invalid scorer token' });
    }

    if (match.status !== 'TIED') {
      return res.status(400).json({ error: 'Match must be tied to start super over' });
    }

    const { openingBatters, bowler, battingTeam, bowlingTeam } = req.body;

    if (!match.superOvers) {
      match.superOvers = [];
    }

    const superOverNumber = match.superOvers.length + 1;
    const isFirstSuperOver = superOverNumber === 1;

    let soBattingTeam, soBowlingTeam;
    if (isFirstSuperOver) {
      soBattingTeam = battingTeam || match.innings2?.battingTeamName;
      soBowlingTeam = bowlingTeam || match.innings1?.battingTeamName;
    } else {
      const prevSO = match.superOvers[match.superOvers.length - 1];
      soBattingTeam = battingTeam || prevSO?.bowlingTeamName;
      soBowlingTeam = bowlingTeam || prevSO?.battingTeamName;
    }

    match.hasSuperOver = true;
    match.status = 'SUPER_OVER';
    match.currentInnings = 1;

    const newSuperOver = {
      battingTeamName: soBattingTeam,
      bowlingTeamName: soBowlingTeam,
      total: 0,
      wickets: 0,
      legalBalls: 0,
      overs: '0.0',
      extras: { wides: 0, noBalls: 0, byes: 0, legByes: 0, penalty: 0 },
      status: 'IN_PROGRESS',
      batters: [],
      bowlers: [],
      lastBallSummary: [],
    };

    if (openingBatters && openingBatters.length === 2) {
      const s0 = openingBatters[0];
      const s1 = openingBatters[1];

      newSuperOver.activeStrikerId = s0.playerId;
      newSuperOver.activeNonStrikerId = s1.playerId;
      newSuperOver.batters = [
        { playerId: s0.playerId, displayName: s0.displayName || s0.playerId, runs: 0, ballsFaced: 0, fours: 0, sixes: 0, isOut: false },
        { playerId: s1.playerId, displayName: s1.displayName || s1.playerId, runs: 0, ballsFaced: 0, fours: 0, sixes: 0, isOut: false },
      ];
    }

    if (bowler) {
      newSuperOver.activeBowlerId = bowler.playerId;
      newSuperOver.bowlers = [
        { playerId: bowler.playerId, displayName: bowler.displayName || bowler.playerId, legalBallsBowled: 0, oversBowled: '0', maidens: 0, runsConceded: 0, wickets: 0, widesBowled: 0, noBallsBowled: 0 },
      ];
    }

    match.superOvers.push(newSuperOver);

    if (isFirstSuperOver) {
      match.superOver1 = newSuperOver;
      match.superOver2 = {
        battingTeamName: soBowlingTeam,
        bowlingTeamName: soBattingTeam,
        total: 0,
        wickets: 0,
        legalBalls: 0,
        overs: '0.0',
        extras: { wides: 0, noBalls: 0, byes: 0, legByes: 0, penalty: 0 },
        status: 'NOT_STARTED',
        batters: [],
        bowlers: [],
        lastBallSummary: [],
        target: null,
      };
    }

    match.markModified('superOvers');
    if (isFirstSuperOver) {
      match.markModified('superOver1');
      match.markModified('superOver2');
    }
    await match.save();

    broadcastMatchUpdate(req, match);

    res.json(match.toPublicJSON());
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/matches/:matchId/complete
 * Complete match manually
 */
router.post('/:matchId/complete', mutationLimiter, authMiddleware, async (req, res, next) => {
  try {
    const match = await Match.findOne({ publicId: req.params.matchId });
    if (!match) return res.status(404).json({ error: 'Match not found' });

    if (!verifyToken(req.scorerToken, match.scorerTokenHash)) {
      return res.status(401).json({ error: 'Invalid scorer token' });
    }

    match.status = 'COMPLETED';

    if (!match.result.winner) {
      const team1Score = match.innings1.total;
      const team2Score = match.innings2.total || 0;
      const target = match.innings2.target || team1Score + 1;

      if (team2Score >= target) {
        const wktsRemaining = 10 - (match.innings2.wickets || 0);
        match.result = {
          winner: match.innings2.battingTeamName || match.team2.teamName,
          resultText: `${match.innings2.battingTeamName || match.team2.teamName} won by ${wktsRemaining} wicket${wktsRemaining !== 1 ? 's' : ''}`,
          margin: wktsRemaining,
          marginType: 'wickets',
        };
      } else {
        const margin = team1Score - team2Score;
        match.result = {
          winner: match.innings1.battingTeamName || match.team1.teamName,
          resultText: `${match.innings1.battingTeamName || match.team1.teamName} won by ${margin} run${margin !== 1 ? 's' : ''}`,
          margin,
          marginType: 'runs',
        };
      }
    }

    // Calculate Man of the Match
    match.result.manOfTheMatch = scoringEngine.calculateManOfTheMatch(match);
    match.markModified('result');

    await match.save();

    broadcastMatchUpdate(req, match);

    res.json(match.toPublicJSON());
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/matches/:matchId/scorecard
 * Get detailed scorecard
 */
router.get('/:matchId/scorecard', readLimiter, async (req, res, next) => {
  try {
    const match = await Match.findOne({ publicId: req.params.matchId });
    if (!match) return res.status(404).json({ error: 'Match not found' });

    res.json(match.toPublicJSON());
  } catch (error) {
    next(error);
  }
});

module.exports = router;