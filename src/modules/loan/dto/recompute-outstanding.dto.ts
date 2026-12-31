import { IsOptional, IsBoolean } from "class-validator";

export class RecomputeOutstandingDto {
  /** If true, only compute and return what would change — do not write. */
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;

  /** If true, also fix loanAccount.remainingBalance to match. */
  @IsOptional()
  @IsBoolean()
  syncAccount?: boolean;

  /** Optional: restrict to these loan statuses. Defaults to all. */
  @IsOptional()
  statuses?: string[];
}
