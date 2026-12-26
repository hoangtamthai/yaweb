import { ENV } from "./env.js";

export type LogLevel = "TRACE" | "DEBUG" | "INFO" | "WARN" | "ERROR" | "NONE";

const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  TRACE: 0,
  DEBUG: 1,
  INFO: 2,
  WARN: 3,
  ERROR: 4,
  NONE: 5,
};

let forceStderr = false;

export function setLoggerStderrMode(enabled: boolean): void {
  forceStderr = enabled;
}

export class Logger {
  private name: string;
  private envLevel: LogLevel;
  private currentPriority: number;

  constructor(name: string, level?: LogLevel) {
    this.name = name.substring(0, 6).padEnd(6, " ").toUpperCase();
    this.envLevel = level ?? ENV.LOG_LEVEL;
    this.currentPriority = LOG_LEVEL_PRIORITY[this.envLevel] ?? 2;
  }

  private shouldLog(level: LogLevel): boolean {
    return LOG_LEVEL_PRIORITY[level] >= this.currentPriority;
  }

  trace(message: string): void {
    if (this.shouldLog("TRACE")) {
      const line = `[${this.name}][T] ${message}`;
      if (forceStderr) console.error(line);
      else console.trace(line);
    }
  }

  debug(message: string): void {
    if (this.shouldLog("DEBUG")) {
      const line = `[${this.name}][D] ${message}`;
      if (forceStderr) console.error(line);
      else console.debug(line);
    }
  }

  log(message: string): void {
    if (this.shouldLog("INFO")) {
      const line = `[${this.name}] ${message}`;
      if (forceStderr) console.error(line);
      else console.log(line);
    }
  }

  warn(message: string): void {
    if (this.shouldLog("WARN")) {
      const line = `[${this.name}][W] ${message}`;
      if (forceStderr) console.error(line);
      else console.warn(line);
    }
  }

  error(message: string): void {
    if (this.shouldLog("ERROR")) {
      console.error(`[${this.name}][E] ${message}`);
    }
  }
}
