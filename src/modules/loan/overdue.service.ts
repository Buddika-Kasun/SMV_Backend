import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { PrismaService } from "../../config/prisma.service";
import { SmsService } from "../sms/sms.service";
import { todayISO } from "../../common/utils/dates";
import { roundTo } from "../../common/utils/financial";
import { EventBusService } from "../event/event-bus.service";

/** How many days between overdue reminder SMS messages. */
const SMS_REMINDER_INTERVAL_DAYS = 7;

/** Marker embedded in the SMS body so we can identify overdue reminders. */
const OVERDUE_SMS_MARKER = "overdue installment";

/** Annual penalty rate (%) by repayment frequency. */
const PENALTY_RATE_DAILY = 5 * 12; // 60% p.a. for Daily loans
const PENALTY_RATE_OTHER = 5 * 12; // 60% p.a. for other frequencies

/**
 * Grace period (days) after the due date before penalty starts accruing.
 *
 * Applies to NON-Daily loans only. Daily loans start accruing the day
 * after the due date (no grace).
 *
 * With GRACE = 3 and due 2025-08-23:
 *   grace ends 2025-08-26 → penalty eligible from 2025-08-26 onward.
 *   (For monthly loans, the anniversary check then lands the first
 *    accrual on 2025-09-23 — well past grace.)
 */
const PENALTY_GRACE_DAYS = 3;

/**
 * Days per penalty period for monthly accrual.
 *   delta = base × (annualRate / 100 / 365) × 30
 */
const PENALTY_DAYS_PER_MONTH = 30;

const MS_PER_DAY = 1000 * 60 * 60 * 24;

type OverdueProcessResult = "No change" | "Marked overdue" | "Reverted active";

@Injectable()
export class OverdueService {
  private readonly logger = new Logger(OverdueService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sms: SmsService,
    private readonly eventBus: EventBusService,
  ) {}

  // ---------------------------------------------------------------------------
  // Cron 1 — Overdue check (07:00 Asia/Colombo)
  //   Marks loans Overdue / reverts to Active, sends reminder SMS.
  //   Does NOT touch balances — penalty accrual is Cron 2.
  // ---------------------------------------------------------------------------
  @Cron("0 7 * * *", {
    name: "overdue-check",
    timeZone: "Asia/Colombo",
  })
  async handleOverdueCheck(): Promise<void> {
    this.logger.log("Running overdue check...");

    const today = todayISO();

    const activeLoans = await this.prisma.loan.findMany({
      where: {
        status: { in: ["Active", "Overdue"] },
      },
      include: {
        customer: true,
        installments: {
          orderBy: { installmentNumber: "asc" },
        },
      },
    });

    this.logger.log(`Checking ${activeLoans.length} active loan(s)`);

    let marked = 0;
    let reverted = 0;
    let smsSent = 0;

    for (const loan of activeLoans) {
      const result = await this.processLoanOverdue(loan, today);
      if (result.status === "Marked overdue") marked++;
      else if (result.status === "Reverted active") reverted++;
      if (result.smsSent) smsSent++;
    }

    this.logger.log(
      `Overdue check complete. Marked: ${marked}, Reverted: ${reverted}, SMS sent: ${smsSent}`,
    );

    await this.eventBus.publish({
      type: "stats.changed",
      payload: { source: "overdue-cron", marked, reverted, smsSent },
    });
  }

  // ---------------------------------------------------------------------------
  // Cron 2 — Penalty accrual (07:05 Asia/Colombo, right after Cron 1)
  //   Runs daily. Behaviour per frequency:
  //     - Daily:   accrues every day (no grace), calendar-day compounding
  //     - Others:  accrues on the due-day anniversary, monthly compounding
  //   Increments penaltyAmount + outstandingBalance + account mirror
  //   by the same delta, atomically.
  // ---------------------------------------------------------------------------
  @Cron("5 7 * * *", {
    name: "overdue-penalty-accrual",
    timeZone: "Asia/Colombo",
  })
  async handlePenaltyAccrual(): Promise<void> {
    this.logger.log("Running penalty accrual...");

    const today = todayISO();
    const todayDate = new Date(today + "T00:00:00Z");

    const overdueLoans = await this.prisma.loan.findMany({
      where: { status: "Overdue" },
      include: {
        installments: {
          orderBy: { installmentNumber: "asc" },
        },
      },
    });

    this.logger.log(
      `Checking penalty for ${overdueLoans.length} overdue loan(s)`,
    );

    let accrued = 0;
    let skipped = 0;

    for (const loan of overdueLoans) {
      try {
        const didAccrue = await this.accruePenaltyForLoan(loan, todayDate);
        if (didAccrue) accrued++;
        else skipped++;
      } catch (err) {
        this.logger.error(
          `Penalty accrual failed for ${loan.loanNumber}: ${err}`,
        );
        skipped++;
      }
    }

    this.logger.log(
      `Penalty accrual complete. Accrued: ${accrued}, Skipped: ${skipped}`,
    );

    await this.eventBus.publish({
      type: "stats.changed",
      payload: { source: "penalty-accrual", accrued, skipped },
    });

    if (accrued > 0) {
      await this.eventBus.publish({
        type: "loans.changed",
        payload: { action: "penalty_accrued", accrued },
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Penalty accrual for one loan — frequency-aware, compound, grace-aware.
  //
  //   base  = Σ overdue installment.remainingAmount + loan.penaltyAmount
  //   delta = base × (annualRate / 100 / 365) × periodDays (compounded)
  //
  //   Daily loans:   periodDays = 1 per day, calendar-day compounding
  //   Other loans:   periodDays = 30 per month, accrues on due-day
  //                  anniversary, grace applies
  //
  // Returns true if a penalty increment was written.
  // ---------------------------------------------------------------------------
  private async accruePenaltyForLoan(
    loan: any,
    todayDate: Date,
  ): Promise<boolean> {
    // ---- 1. Overdue installments (past due, not fully paid) ----
    const overdueInstallments = (loan.installments ?? []).filter(
      (inst: any) =>
        inst.status !== "Paid" &&
        Number(inst.remainingAmount) > 0 &&
        new Date(inst.dueDate).getTime() < todayDate.getTime(),
    );

    if (overdueInstallments.length === 0) {
      return false;
    }

    // ---- 2. Idempotency: already accrued today? ----
    const lastAccrued = loan.penaltyLastAccrued
      ? new Date(loan.penaltyLastAccrued)
      : null;

    if (lastAccrued && lastAccrued.getTime() >= todayDate.getTime()) {
      return false;
    }

    // ---- 3. Earliest overdue installment (anchor) ----
    const earliestDue = overdueInstallments.reduce(
      (min: Date, inst: any) =>
        new Date(inst.dueDate).getTime() < min.getTime()
          ? new Date(inst.dueDate)
          : min,
      new Date(overdueInstallments[0].dueDate),
    );

    // ---- 4. Base and rate (common to both paths) ----
    const isDaily = loan.repaymentFrequency === "Daily";

    const annualRatePct = isDaily ? PENALTY_RATE_DAILY : PENALTY_RATE_OTHER;

    const dailyRate = annualRatePct / 100 / 365;

    const overduePrincipalInterest = roundTo(
      overdueInstallments.reduce(
        (sum: number, inst: any) => sum + Number(inst.remainingAmount),
        0,
      ),
    );

    const outstandingPenalty = roundTo(
      Math.max(0, Number(loan.penaltyAmount ?? 0)),
    );

    const startingBase = roundTo(overduePrincipalInterest + outstandingPenalty);

    if (startingBase <= 0) {
      return false;
    }

    // ---- 5a. DAILY loans: accrue every calendar day, no grace ----
    if (isDaily) {
      const anchor = lastAccrued ?? earliestDue;

      const days = Math.max(
        0,
        Math.floor((todayDate.getTime() - anchor.getTime()) / MS_PER_DAY),
      );

      if (days <= 0) {
        return false;
      }

      // Day-by-day compounding across the elapsed days
      let runningBase = startingBase;
      let totalDelta = 0;

      for (let d = 0; d < days; d++) {
        const dayDelta = roundTo(runningBase * dailyRate);
        totalDelta = roundTo(totalDelta + dayDelta);
        runningBase = roundTo(runningBase + dayDelta);
      }

      if (totalDelta <= 0) {
        return false;
      }

      await this.persistPenalty(
        loan,
        todayDate,
        totalDelta,
        startingBase,
        overduePrincipalInterest,
        outstandingPenalty,
        `Daily, ${days}d @ ${annualRatePct}% p.a., ${overdueInstallments.length} overdue inst.`,
      );

      return true;
    }

    // ---- 5b. NON-DAILY loans: grace + monthly anniversary ----
    //   Grace: penalty starts after PENALTY_GRACE_DAYS
    const graceEnd = new Date(
      earliestDue.getTime() + PENALTY_GRACE_DAYS * MS_PER_DAY,
    );

    if (todayDate.getTime() < graceEnd.getTime()) {
      return false;
    }

    //   Monthly anniversary: accrue only on the due-day-of-month
    //   e.g. due 2025-08-23 → accrue on 2025-09-23, 2025-10-23, ...
    const dueDay = earliestDue.getUTCDate();

    if (todayDate.getUTCDate() !== dueDay) {
      return false;
    }
    if (todayDate.getTime() <= earliestDue.getTime()) {
      return false;
    }

    // ---- 6. Months elapsed since the last accrual (or earliestDue) ----
    const anchor = lastAccrued ?? earliestDue;

    const monthsElapsed =
      (todayDate.getUTCFullYear() - anchor.getUTCFullYear()) * 12 +
      (todayDate.getUTCMonth() - anchor.getUTCMonth());

    if (monthsElapsed <= 0) {
      return false;
    }

    // ---- 7. Compound month by month ----
    let runningBase = startingBase;
    let totalDelta = 0;

    for (let m = 0; m < monthsElapsed; m++) {
      const monthDelta = roundTo(
        runningBase * dailyRate * PENALTY_DAYS_PER_MONTH,
      );
      totalDelta = roundTo(totalDelta + monthDelta);
      runningBase = roundTo(runningBase + monthDelta);
    }

    if (totalDelta <= 0) {
      return false;
    }

    await this.persistPenalty(
      loan,
      todayDate,
      totalDelta,
      startingBase,
      overduePrincipalInterest,
      outstandingPenalty,
      `${monthsElapsed} month(s) × ${PENALTY_DAYS_PER_MONTH}d @ ${annualRatePct}% p.a., ${overdueInstallments.length} overdue inst.`,
    );

    return true;
  }

  // ---------------------------------------------------------------------------
  // Shared persistence helper: atomic increment of penalty + outstanding
  // + account mirror.
  // ---------------------------------------------------------------------------
  private async persistPenalty(
    loan: any,
    todayDate: Date,
    delta: number,
    startingBase: number,
    overduePrincipalInterest: number,
    outstandingPenalty: number,
    detail: string,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.loan.update({
        where: { id: loan.id },
        data: {
          penaltyAmount: { increment: delta },
          outstandingBalance: { increment: delta },
          penaltyLastAccrued: todayDate,
        },
      });

      if (loan.accountId) {
        await tx.loanAccount.update({
          where: { id: loan.accountId },
          data: { remainingBalance: { increment: delta } },
        });
      }
    });

    this.logger.log(
      `Loan ${loan.loanNumber}: +${delta} penalty ` +
        `(base ${startingBase} = P+I ${overduePrincipalInterest} + existing ${outstandingPenalty}; ${detail})`,
    );
  }

  // ---------------------------------------------------------------------------
  // Process a single loan — status transitions + reminder SMS
  // ---------------------------------------------------------------------------
  private async processLoanOverdue(
    loan: any,
    today: string,
  ): Promise<{ status: OverdueProcessResult; smsSent: boolean }> {
    const overdueInstallments = loan.installments.filter(
      (inst: any) =>
        inst.status !== "Paid" &&
        Number(inst.remainingAmount) > 0 &&
        new Date(inst.dueDate).toISOString().slice(0, 10) < today,
    );

    // ---------------------------------------------------------
    // Case 1: No overdue installments
    // ---------------------------------------------------------
    if (overdueInstallments.length === 0) {
      if (loan.status === "Overdue") {
        await this.prisma.loan.update({
          where: { id: loan.id },
          data: { status: "Active" },
        });

        this.logger.log(
          `Loan ${loan.loanNumber} reverted to Active (all caught up)`,
        );

        await this.eventBus.publish({
          type: "loans.changed",
          payload: {
            action: "Reverted active",
            loanId: loan.id,
            loanNumber: loan.loanNumber,
            source: "overdue-cron",
          },
        });

        return { status: "Reverted active", smsSent: false };
      }

      return { status: "No change", smsSent: false };
    }

    // ---------------------------------------------------------
    // Case 2: There are overdue installments
    // ---------------------------------------------------------
    const totalOverdueAmount = roundTo(
      overdueInstallments.reduce(
        (sum: number, inst: any) => sum + Number(inst.remainingAmount),
        0,
      ),
    );

    const earliestDueDate = overdueInstallments[0].dueDate
      .toISOString()
      .slice(0, 10);
    const oldestInstallmentNumber = overdueInstallments[0].installmentNumber;

    for (const inst of overdueInstallments) {
      if (inst.status === "Overdue") continue;

      await this.prisma.installment.update({
        where: { id: inst.id },
        data: { status: "Overdue" },
      });
    }

    const transitionedToOverdue = loan.status !== "Overdue";

    if (transitionedToOverdue) {
      await this.prisma.loan.update({
        where: { id: loan.id },
        data: { status: "Overdue" },
      });

      this.logger.log(
        `Loan ${loan.loanNumber} marked Overdue — ${overdueInstallments.length} installment(s), LKR ${totalOverdueAmount.toLocaleString()}`,
      );

      await this.eventBus.publish({
        type: "loans.changed",
        payload: {
          action: "Marked overdue",
          loanId: loan.id,
          loanNumber: loan.loanNumber,
          overdueCount: overdueInstallments.length,
          overdueAmount: totalOverdueAmount,
          source: "overdue-cron",
        },
      });
    }

    // ---------------------------------------------------------
    // SMS reminder — first overdue OR 7 days since the last one
    // ---------------------------------------------------------
    const smsSent = await this.maybeSendOverdueSms(
      loan,
      totalOverdueAmount,
      earliestDueDate,
      oldestInstallmentNumber,
      transitionedToOverdue,
    );

    return {
      status: transitionedToOverdue ? "Marked overdue" : "No change",
      smsSent,
    };
  }

  // ---------------------------------------------------------------------------
  // Decide whether to send the SMS (reads SMSLog)
  // ---------------------------------------------------------------------------
  private async maybeSendOverdueSms(
    loan: any,
    amount: number,
    dueDate: string,
    installmentNumber: number,
    justBecameOverdue: boolean,
  ): Promise<boolean> {
    const now = new Date();

    const lastOverdueSms = await this.prisma.sMSLog.findFirst({
      where: {
        loanId: loan.id,
        message: { contains: OVERDUE_SMS_MARKER, mode: "insensitive" },
      },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });

    const lastSentAt = lastOverdueSms?.createdAt ?? null;

    // First-time overdue → always send immediately
    if (justBecameOverdue) {
      return this.sendOverdueSms(loan, amount, dueDate, installmentNumber);
    }

    // Already overdue — enforce 7-day throttle
    if (lastSentAt) {
      const daysSinceLast = (now.getTime() - lastSentAt.getTime()) / MS_PER_DAY;

      if (daysSinceLast < SMS_REMINDER_INTERVAL_DAYS) {
        this.logger.log(
          `Skipping SMS for ${loan.loanNumber} — last reminder ${Math.floor(
            daysSinceLast,
          )}d ago (interval ${SMS_REMINDER_INTERVAL_DAYS}d)`,
        );
        return false;
      }
    }

    return this.sendOverdueSms(loan, amount, dueDate, installmentNumber);
  }

  // ---------------------------------------------------------------------------
  // Send SMS via the gateway
  // ---------------------------------------------------------------------------
  private async sendOverdueSms(
    loan: any,
    amount: number,
    dueDate: string,
    installmentNumber: number,
  ): Promise<boolean> {
    try {
      const message =
        `Dear ${loan.customer.fullName}, your loan ${loan.loanNumber} ` +
        `has an overdue installment #${installmentNumber} of LKR ${amount.toLocaleString(
          "en-LK",
          { minimumFractionDigits: 2 },
        )} ` +
        `due on ${dueDate}. Please settle at your earliest. SMV Holdings.`;

      await this.sms.send({
        recipient: loan.customer.phone,
        message,
        loanId: loan.id,
        customerName: loan.customer.fullName,
        amount,
      });

      this.logger.log(`Overdue SMS sent to ${loan.customer.phone}`);
      return true;
    } catch (error) {
      this.logger.error(
        `Failed to send overdue SMS for ${loan.loanNumber}: ${error}`,
      );
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Manual trigger — all loans
  // ---------------------------------------------------------------------------
  async runNow(): Promise<{
    marked: number;
    reverted: number;
    smsSent: number;
  }> {
    this.logger.log("Manual overdue check triggered");

    const today = todayISO();

    const activeLoans = await this.prisma.loan.findMany({
      where: { status: { in: ["Active", "Overdue"] } },
      include: {
        customer: true,
        installments: { orderBy: { installmentNumber: "asc" } },
      },
    });

    let marked = 0;
    let reverted = 0;
    let smsSent = 0;

    for (const loan of activeLoans) {
      const result = await this.processLoanOverdue(loan, today);
      if (result.status === "Marked overdue") marked++;
      else if (result.status === "Reverted active") reverted++;
      if (result.smsSent) smsSent++;
    }

    await this.handlePenaltyAccrual();

    await this.eventBus.publish({
      type: "stats.changed",
      payload: { source: "overdue-manual", marked, reverted, smsSent },
    });

    this.logger.log(
      `Manual run complete. Marked: ${marked}, Reverted: ${reverted}, SMS sent: ${smsSent}`,
    );

    return { marked, reverted, smsSent };
  }

  // ---------------------------------------------------------------------------
  // Manual trigger — overdue check for ONE loan on a given date
  // ---------------------------------------------------------------------------
  async runOverdueCheckForLoan(
    loanId: string,
    date?: string,
  ): Promise<{
    loanId: string;
    date: string;
    status: OverdueProcessResult;
    smsSent: boolean;
  }> {
    const today = (date ?? todayISO()).slice(0, 10);

    this.logger.log(`Manual overdue check for loan ${loanId} on ${today}`);

    const loan = await this.prisma.loan.findUnique({
      where: { id: loanId },
      include: {
        customer: true,
        installments: { orderBy: { installmentNumber: "asc" } },
      },
    });

    if (!loan) {
      throw new NotFoundException("Loan not found");
    }

    if (loan.status !== "Active" && loan.status !== "Overdue") {
      throw new BadRequestException(
        `Loan status ${loan.status} is not eligible for overdue check`,
      );
    }

    const result = await this.processLoanOverdue(loan, today);

    await this.eventBus.publish({
      type: "stats.changed",
      payload: {
        source: "overdue-manual-loan",
        loanId,
        date: today,
        marked: result.status === "Marked overdue" ? 1 : 0,
        reverted: result.status === "Reverted active" ? 1 : 0,
        smsSent: result.smsSent ? 1 : 0,
      },
    });

    this.logger.log(
      `Manual overdue check done for ${loan.loanNumber} on ${today}: ` +
        `${result.status}${result.smsSent ? " (SMS sent)" : ""}`,
    );

    return {
      loanId,
      date: today,
      status: result.status,
      smsSent: result.smsSent,
    };
  }

  // ---------------------------------------------------------------------------
  // Manual trigger — penalty accrual for ONE loan on a given date
  // ---------------------------------------------------------------------------
  async accruePenaltyForLoanOnDate(
    loanId: string,
    date?: string,
  ): Promise<{
    loanId: string;
    date: string;
    accrued: boolean;
  }> {
    const today = (date ?? todayISO()).slice(0, 10);
    const todayDate = new Date(today + "T00:00:00Z");

    this.logger.log(`Manual penalty accrual for loan ${loanId} on ${today}`);

    const loan = await this.prisma.loan.findUnique({
      where: { id: loanId },
      include: {
        installments: { orderBy: { installmentNumber: "asc" } },
      },
    });

    if (!loan) {
      throw new NotFoundException("Loan not found");
    }

    if (loan.status !== "Overdue") {
      throw new BadRequestException(
        `Loan status ${loan.status} is not eligible for penalty accrual`,
      );
    }

    const accrued = await this.accruePenaltyForLoan(loan, todayDate);

    await this.eventBus.publish({
      type: "stats.changed",
      payload: {
        source: "penalty-manual-loan",
        loanId,
        date: today,
        accrued: accrued ? 1 : 0,
      },
    });

    if (accrued) {
      await this.eventBus.publish({
        type: "loans.changed",
        payload: {
          action: "penalty_accrued",
          loanId,
          date: today,
          source: "penalty-manual-loan",
        },
      });
    }

    this.logger.log(
      `Manual penalty accrual done for ${loan.loanNumber} on ${today}: ` +
        `${accrued ? "accrued" : "no change"}`,
    );

    return { loanId, date: today, accrued };
  }

  // ---------------------------------------------------------------------------
  // Manual trigger — BOTH overdue check + penalty accrual for ONE loan
  // ---------------------------------------------------------------------------
  async runAllForLoan(
    loanId: string,
    date?: string,
  ): Promise<{
    loanId: string;
    date: string;
    overdueCheck: { status: OverdueProcessResult; smsSent: boolean };
    penalty: { accrued: boolean };
  }> {
    const today = (date ?? todayISO()).slice(0, 10);

    const overdueCheck = await this.runOverdueCheckForLoan(loanId, today);

    // Re-fetch status after the check — the loan may have just become Overdue.
    const fresh = await this.prisma.loan.findUnique({
      where: { id: loanId },
      select: { status: true },
    });

    let penalty = { accrued: false };

    if (fresh?.status === "Overdue") {
      const p = await this.accruePenaltyForLoanOnDate(loanId, today);
      penalty = { accrued: p.accrued };
    }

    return {
      loanId,
      date: today,
      overdueCheck: {
        status: overdueCheck.status,
        smsSent: overdueCheck.smsSent,
      },
      penalty,
    };
  }
}
