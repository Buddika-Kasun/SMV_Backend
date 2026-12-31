import { IsOptional, IsString, Matches } from "class-validator";

export class ManualOverdueDto {
  /** Optional ISO date (YYYY-MM-DD). Defaults to today (Asia/Colombo). */
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: "date must be YYYY-MM-DD",
  })
  date?: string;
}
