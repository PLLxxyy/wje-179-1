import { Router, Response } from 'express';
import db from '../db';
import { AuthRequest, authMiddleware } from '../middleware/auth';

const router = Router();

const BADGE_DEFINITIONS = [
  { code: 'first_checkin', name: '初出茅庐', description: '完成第一次打卡', icon: '🌟', category: 'milestone' },
  { code: 'streak_3', name: '三日之约', description: '连续3天完成练习目标', icon: '🔥', category: 'streak' },
  { code: 'streak_7', name: '坚持一周', description: '连续7天完成练习目标', icon: '🔥', category: 'streak' },
  { code: 'streak_14', name: '两周不断', description: '连续14天完成练习目标', icon: '🔥', category: 'streak' },
  { code: 'streak_30', name: '月度达人', description: '连续30天完成练习目标', icon: '🔥', category: 'streak' },
  { code: 'total_1h', name: '初窥门径', description: '累计练习时长达到1小时', icon: '⏱️', category: 'duration' },
  { code: 'total_10h', name: '小有所成', description: '累计练习时长达到10小时', icon: '⏱️', category: 'duration' },
  { code: 'total_50h', name: '勤学苦练', description: '累计练习时长达到50小时', icon: '⏱️', category: 'duration' },
  { code: 'total_100h', name: '百时功成', description: '累计练习时长达到100小时', icon: '⏱️', category: 'duration' },
  { code: 'sessions_10', name: '练习新星', description: '累计完成10次练习', icon: '🎵', category: 'session' },
  { code: 'sessions_50', name: '练习达人', description: '累计完成50次练习', icon: '🎵', category: 'session' },
  { code: 'sessions_100', name: '练习大师', description: '累计完成100次练习', icon: '🎵', category: 'session' },
  { code: 'daily_120', name: '铁人模式', description: '单日练习超过120分钟', icon: '💪', category: 'milestone' },
];

function ensureAchievements() {
  const count = (db.prepare('SELECT COUNT(*) as c FROM achievements').get() as any).c;
  if (count === 0) {
    const insert = db.prepare('INSERT INTO achievements (code, name, description, icon, category) VALUES (?, ?, ?, ?, ?)');
    for (const badge of BADGE_DEFINITIONS) {
      insert.run(badge.code, badge.name, badge.description, badge.icon, badge.category);
    }
  }
}

// 本地日期格式化（避免时区偏移问题）
export function toLocalDateString(d: Date): string {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// 使用本地日期计算天数差（避免时区回退）
function dateDiffDays(dateStr1: string, dateStr2: string): number {
  const [y1, m1, d1] = dateStr1.split('-').map(Number);
  const [y2, m2, d2] = dateStr2.split('-').map(Number);
  const dt1 = new Date(y1, m1 - 1, d1, 12, 0, 0);
  const dt2 = new Date(y2, m2 - 1, d2, 12, 0, 0);
  return Math.round((dt2.getTime() - dt1.getTime()) / 86400000);
}

// 创建本地日期（年, 月1-12, 日）
function createLocalDate(year: number, month: number, day: number): Date {
  return new Date(year, month - 1, day, 12, 0, 0);
}

export function calcStreaks(userId: number): { currentStreak: number; bestStreak: number } {
  const today = toLocalDateString(new Date());
  const allCheckins = db.prepare(`
    SELECT date, goal_met FROM checkin_records
    WHERE user_id = ? AND date <= ? ORDER BY date DESC
  `).all(userId, today) as any[];

  // 计算当前连续天数：从今天开始往前，日期必须相邻且达标
  let currentStreak = 0;
  let cursorDate = today;
  for (const rec of allCheckins) {
    const diff = dateDiffDays(rec.date, cursorDate);
    if (diff === 0) {
      // 今天的记录
      if (rec.goal_met) {
        currentStreak++;
        const [y, m, d] = cursorDate.split('-').map(Number);
        const prev = createLocalDate(y, m, d);
        prev.setDate(prev.getDate() - 1);
        cursorDate = toLocalDateString(prev);
      } else {
        break;
      }
    } else if (diff === 1) {
      // 正好是前一天
      if (rec.goal_met) {
        currentStreak++;
        const [y, m, d] = rec.date.split('-').map(Number);
        const prev = createLocalDate(y, m, d);
        prev.setDate(prev.getDate() - 1);
        cursorDate = toLocalDateString(prev);
      } else {
        break;
      }
    } else {
      // 有断档（中间某天没有打卡记录），直接终止
      break;
    }
  }

  // 计算最佳连续天数（正序，检查日期相邻）
  const orderedCheckins = db.prepare(`
    SELECT date, goal_met FROM checkin_records WHERE user_id = ? ORDER BY date
  `).all(userId) as any[];

  let bestStreak = 0;
  let tmpStreak = 0;
  let lastDate: string | null = null;

  for (const rec of orderedCheckins) {
    if (rec.goal_met) {
      if (lastDate === null) {
        tmpStreak = 1;
      } else {
        const diff = dateDiffDays(lastDate, rec.date);
        if (diff === 1) {
          tmpStreak++;
        } else {
          // 日期不相邻，重置
          tmpStreak = 1;
        }
      }
      lastDate = rec.date;
      bestStreak = Math.max(bestStreak, tmpStreak);
    } else {
      // 未达标，中断
      tmpStreak = 0;
      lastDate = rec.date;
    }
  }

  return { currentStreak, bestStreak };
}

export function checkAndAwardAchievements(userId: number): string[] {
  ensureAchievements();

  const unlocked = db.prepare('SELECT achievement_id FROM user_achievements WHERE user_id = ?').all(userId) as any[];
  const unlockedIds = new Set(unlocked.map(u => u.achievement_id));
  const newlyUnlocked: string[] = [];

  const totalStats = db.prepare(`
    SELECT COALESCE(SUM(duration), 0) as total_duration, COUNT(*) as total_sessions
    FROM practice_logs WHERE user_id = ?
  `).get(userId) as any;

  const today = toLocalDateString(new Date());
  const allCheckins = db.prepare(`
    SELECT date, goal_met, total_duration FROM checkin_records
    WHERE user_id = ? AND date <= ? ORDER BY date DESC
  `).all(userId, today) as any[];

  const { bestStreak } = calcStreaks(userId);

  const hasAnyCheckin = allCheckins.length > 0;
  const maxDailyDuration = allCheckins.length > 0 ? Math.max(...allCheckins.map((c: any) => c.total_duration)) : 0;

  const conditions: Record<string, boolean> = {
    first_checkin: hasAnyCheckin,
    streak_3: bestStreak >= 3,
    streak_7: bestStreak >= 7,
    streak_14: bestStreak >= 14,
    streak_30: bestStreak >= 30,
    total_1h: totalStats.total_duration >= 60,
    total_10h: totalStats.total_duration >= 600,
    total_50h: totalStats.total_duration >= 3000,
    total_100h: totalStats.total_duration >= 6000,
    sessions_10: totalStats.total_sessions >= 10,
    sessions_50: totalStats.total_sessions >= 50,
    sessions_100: totalStats.total_sessions >= 100,
    daily_120: maxDailyDuration >= 120,
  };

  const insertUA = db.prepare('INSERT OR IGNORE INTO user_achievements (user_id, achievement_id) VALUES (?, ?)');
  const allAchievements = db.prepare('SELECT id, code, name FROM achievements').all() as any[];

  for (const ach of allAchievements) {
    if (!unlockedIds.has(ach.id) && conditions[ach.code]) {
      insertUA.run(userId, ach.id);
      newlyUnlocked.push(ach.name);
    }
  }

  return newlyUnlocked;
}

router.get('/', authMiddleware, (req: AuthRequest, res: Response) => {
  try {
    ensureAchievements();

    const allAchievements = db.prepare('SELECT * FROM achievements ORDER BY category, id').all() as any[];
    const userAch = db.prepare('SELECT achievement_id, unlocked_at FROM user_achievements WHERE user_id = ?').all(req.userId) as any[];

    const unlockedMap = new Map(userAch.map(u => [u.achievement_id, u.unlocked_at]));

    const result = allAchievements.map(a => ({
      ...a,
      unlocked: unlockedMap.has(a.id),
      unlocked_at: unlockedMap.get(a.id) || null,
    }));

    res.json({ achievements: result, total: allAchievements.length, unlocked: userAch.length });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/check', authMiddleware, (req: AuthRequest, res: Response) => {
  try {
    const newlyUnlocked = checkAndAwardAchievements(req.userId!);
    res.json({ newlyUnlocked });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
