const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const IST_TIMEZONE = 'Asia/Kolkata';

const dayjsLike = {
  IST_TIMEZONE,
  addDays(date, days) {
    const d = new Date(date);
    d.setDate(d.getDate() + days);
    return d;
  },
  addWeeks(date, weeks) {
    return dayjsLike.addDays(date, weeks * 7);
  },
  addMonths(date, months) {
    const d = new Date(date);
    const targetMonth = d.getMonth() + months;
    d.setMonth(targetMonth);
    return d;
  },
  startOfDay(date) {
    const d = new Date(date);
    d.setHours(0, 0, 0, 0);
    return d;
  },
  getISTParts(date = new Date()) {
    const d = new Date(new Date(date).getTime() + IST_OFFSET_MS);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth(),
      day: d.getUTCDate(),
    };
  },
  startOfISTDay(date = new Date()) {
    const { year, month, day } = dayjsLike.getISTParts(date);
    return new Date(Date.UTC(year, month, day, 0, 0, 0, 0) - IST_OFFSET_MS);
  },
  endOfISTDay(date = new Date()) {
    const { year, month, day } = dayjsLike.getISTParts(date);
    return new Date(Date.UTC(year, month, day, 23, 59, 59, 999) - IST_OFFSET_MS);
  },
  istDaysBetween(a, b) {
    const MS_PER_DAY = 1000 * 60 * 60 * 24;
    return Math.round((dayjsLike.startOfISTDay(b) - dayjsLike.startOfISTDay(a)) / MS_PER_DAY);
  },
  formatISTDate(date) {
    return new Date(date).toLocaleDateString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      timeZone: IST_TIMEZONE,
    });
  },
  daysBetween(a, b) {
    const MS_PER_DAY = 1000 * 60 * 60 * 24;
    return Math.floor((dayjsLike.startOfDay(b) - dayjsLike.startOfDay(a)) / MS_PER_DAY);
  },
  isBefore(a, b) {
    return new Date(a).getTime() < new Date(b).getTime();
  },
};

module.exports = dayjsLike;
