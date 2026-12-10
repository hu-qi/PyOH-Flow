#![cfg_attr(target_os = "none", no_std)]
//! WS63 Rust firmware POC. The C SDK owns startup/RTOS/driver initialization.
//! All symbols use the C ABI; no allocation, unwinding, std or direct MMIO.

#[cfg(test)]
extern crate std;

unsafe extern "C" {
    fn pyoh_ws63_log(ptr: *const u8, len: usize) -> i32;
    fn pyoh_ws63_sleep_ms(milliseconds: u32) -> i32;
    fn pyoh_ws63_gpio_probe() -> i32;
}

fn log(text: &str) {
    // Stable utf8 bytes, valid throughout the synchronous C call.
    let _ = unsafe { pyoh_ws63_log(text.as_ptr(), text.len()) };
}

/// Called by an RTOS thread created from the SDK's APP_FEATURE_INIT C entry.
/// Returns 0 on success; -2 means GPIO is deliberately disabled, not a failure.
#[unsafe(no_mangle)]
pub extern "C" fn pyoh_ws63_rust_entry() -> i32 {
    log("[RustWS63] BOOT\r\n");
    for _ in 0..3 {
        if unsafe { pyoh_ws63_sleep_ms(100) } != 0 {
            log("[RustWS63] RTOS:FAIL\r\n");
            return -1;
        }
    }
    log("[RustWS63] RTOS:PASS\r\n");
    let gpio = unsafe { pyoh_ws63_gpio_probe() };
    match gpio {
        0 => log("[RustWS63] GPIO:PASS\r\n"),
        -2 => log("[RustWS63] GPIO:SKIPPED\r\n"),
        _ => {
            log("[RustWS63] GPIO:FAIL\r\n");
            return gpio;
        }
    }
    log("[RustWS63] DONE\r\n");
    0
}

#[cfg(all(target_os = "none", not(test)))]
#[panic_handler]
fn panic(_info: &core::panic::PanicInfo<'_>) -> ! {
    // Fail-stop: never unwind across C/RTOS frames.
    loop { core::hint::spin_loop(); }
}

#[cfg(test)]
mod tests {
    //! Issue #22：FFI 入口测试覆盖。原有用例只有「GPIO 未配置」一条 happy path，
    //! RTOS 失败、GPIO 失败分支与日志文本都没有覆盖。这里把三个 C 侧桩函数改成
    //! 可用原子变量驱动的可配置桩，并用全局锁串行化（#[test] 默认并行）。
    use super::*;
    use std::sync::atomic::{AtomicI32, AtomicUsize, Ordering};
    use std::sync::{Mutex, MutexGuard, OnceLock};

    static TICKS: AtomicUsize = AtomicUsize::new(0);
    static LOGS: AtomicUsize = AtomicUsize::new(0);
    /// 第 N 次 sleep 调用返回失败（0 表示永不失败）。
    static SLEEP_FAIL_AT: AtomicUsize = AtomicUsize::new(0);
    /// gpio_probe 的返回值；-2 表示 GPIO 未配置（设计内的跳过）。
    static GPIO_RC: AtomicI32 = AtomicI32::new(-2);
    static LOG_LINES: OnceLock<Mutex<Vec<String>>> = OnceLock::new();

    fn log_lines() -> &'static Mutex<Vec<String>> {
        LOG_LINES.get_or_init(|| Mutex::new(Vec::new()))
    }

    /// 串行化：所有用例共享静态桩状态。
    fn guard() -> MutexGuard<'static, ()> {
        static LOCK: Mutex<()> = Mutex::new(());
        let guard = LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        TICKS.store(0, Ordering::Relaxed);
        LOGS.store(0, Ordering::Relaxed);
        SLEEP_FAIL_AT.store(0, Ordering::Relaxed);
        GPIO_RC.store(-2, Ordering::Relaxed);
        log_lines()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
        guard
    }

    fn recorded() -> Vec<String> {
        log_lines()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    #[unsafe(no_mangle)]
    extern "C" fn pyoh_ws63_log(ptr: *const u8, len: usize) -> i32 {
        assert!(!ptr.is_null(), "log must never receive a null pointer");
        assert!(len > 0, "log must never receive an empty payload");
        let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
        let text = std::str::from_utf8(bytes).expect("log payload must be valid UTF-8");
        log_lines()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(text.to_string());
        LOGS.fetch_add(1, Ordering::Relaxed);
        0
    }

    #[unsafe(no_mangle)]
    extern "C" fn pyoh_ws63_sleep_ms(ms: u32) -> i32 {
        assert_eq!(ms, 100, "entry must request 100ms ticks");
        let n = TICKS.fetch_add(1, Ordering::Relaxed) + 1;
        let fail_at = SLEEP_FAIL_AT.load(Ordering::Relaxed);
        if fail_at != 0 && n >= fail_at { -1 } else { 0 }
    }

    #[unsafe(no_mangle)]
    extern "C" fn pyoh_ws63_gpio_probe() -> i32 {
        GPIO_RC.load(Ordering::Relaxed)
    }

    #[test]
    fn reaches_rtos_and_skips_unconfigured_gpio() {
        let _lock = guard();
        assert_eq!(pyoh_ws63_rust_entry(), 0);
        assert_eq!(TICKS.load(Ordering::Relaxed), 3);
        let lines = recorded();
        assert_eq!(lines.len(), 4);
        assert_eq!(lines[0], "[RustWS63] BOOT\r\n");
        assert_eq!(lines[1], "[RustWS63] RTOS:PASS\r\n");
        assert_eq!(lines[2], "[RustWS63] GPIO:SKIPPED\r\n");
        assert_eq!(lines[3], "[RustWS63] DONE\r\n");
    }

    #[test]
    fn configured_gpio_reports_pass() {
        let _lock = guard();
        GPIO_RC.store(0, Ordering::Relaxed);
        assert_eq!(pyoh_ws63_rust_entry(), 0);
        let lines = recorded();
        assert!(lines.iter().any(|l| l == "[RustWS63] GPIO:PASS\r\n"));
        assert!(!lines.iter().any(|l| l.contains("SKIPPED")));
        assert_eq!(lines.last().map(String::as_str), Some("[RustWS63] DONE\r\n"));
    }

    #[test]
    fn gpio_failure_is_propagated_and_skips_done() {
        let _lock = guard();
        GPIO_RC.store(-7, Ordering::Relaxed);
        assert_eq!(pyoh_ws63_rust_entry(), -7, "entry must return the gpio error code");
        let lines = recorded();
        assert!(lines.iter().any(|l| l == "[RustWS63] GPIO:FAIL\r\n"));
        assert!(
            !lines.iter().any(|l| l == "[RustWS63] DONE\r\n"),
            "DONE must not be logged when the probe fails"
        );
    }

    #[test]
    fn rtos_failure_aborts_before_gpio_probe() {
        let _lock = guard();
        SLEEP_FAIL_AT.store(2, Ordering::Relaxed); // 第 2 次 tick 失败
        assert_eq!(pyoh_ws63_rust_entry(), -1);
        let lines = recorded();
        assert_eq!(lines.first().map(String::as_str), Some("[RustWS63] BOOT\r\n"));
        assert!(lines.iter().any(|l| l == "[RustWS63] RTOS:FAIL\r\n"));
        assert!(!lines.iter().any(|l| l.contains("RTOS:PASS")));
        assert!(
            !lines.iter().any(|l| l.starts_with("[RustWS63] GPIO")),
            "gpio probe must not run after a failed tick"
        );
    }

    #[test]
    fn all_three_ticks_are_requested_on_success() {
        let _lock = guard();
        GPIO_RC.store(0, Ordering::Relaxed);
        assert_eq!(pyoh_ws63_rust_entry(), 0);
        assert_eq!(TICKS.load(Ordering::Relaxed), 3, "RTOS check must issue exactly 3 ticks");
        assert_eq!(LOGS.load(Ordering::Relaxed), recorded().len());
    }

    #[test]
    fn entry_is_reentrant_across_calls() {
        let _lock = guard();
        GPIO_RC.store(-2, Ordering::Relaxed);
        assert_eq!(pyoh_ws63_rust_entry(), 0);
        let first = TICKS.load(Ordering::Relaxed);
        assert_eq!(pyoh_ws63_rust_entry(), 0);
        assert_eq!(TICKS.load(Ordering::Relaxed), first * 2);
        assert_eq!(recorded().len(), 8);
    }
}
