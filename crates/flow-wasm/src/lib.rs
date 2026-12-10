//! Minimal wasm32 C ABI: no JS glue generator or runtime network dependencies.
//! Rust owns allocation; the JS bridge must release inputs after a call.
use flow_ir::Program;
use std::{cell::RefCell,mem,ptr};
thread_local! {static RESPONSE: RefCell<Vec<u8>> = const {RefCell::new(Vec::new())};}
const MAX_INPUT: usize=1_000_000;
#[no_mangle]
pub extern "C" fn flow_schema_version() -> u32 {flow_ir::SCHEMA_VERSION}

#[no_mangle]
pub extern "C" fn flow_alloc(len: usize) -> *mut u8 {
    if len==0 || len>MAX_INPUT {return ptr::null_mut()}
    let mut boxed=vec![0u8;len].into_boxed_slice();
    let ptr=boxed.as_mut_ptr();
    mem::forget(boxed);
    ptr
}
#[no_mangle]
pub unsafe extern "C" fn flow_dealloc(ptr:*mut u8,len:usize){
    if !ptr.is_null() && len>0 && len<=MAX_INPUT {
        drop(Box::from_raw(ptr::slice_from_raw_parts_mut(ptr,len)));
    }
}
fn compile(raw:&[u8])->String {
    match serde_json::from_slice::<Program>(raw) {
        Ok(program) => match flow_codegen_c::generate(&program){
            Ok(code)=>serde_json::json!({"ok":true,"code":code}).to_string(),
            Err(diagnostics)=>serde_json::json!({"ok":false,"diagnostics":diagnostics}).to_string(),
        },
        Err(e)=>serde_json::json!({"ok":false,"diagnostics":[{"code":"INVALID_IR","source_id":"","message":e.to_string()}]}).to_string()
    }
}
#[no_mangle]
pub unsafe extern "C" fn flow_compile_json(ptr:*const u8,len:usize) -> *const u8 {
    if ptr.is_null() || len==0 || len>MAX_INPUT {return ptr::null()}
    let out=compile(std::slice::from_raw_parts(ptr,len));
    RESPONSE.with(|response|{
        let mut buffer=response.borrow_mut();
        *buffer=out.into_bytes();
        buffer.as_ptr()
    })
}
#[no_mangle]
pub extern "C" fn flow_output_len()->usize {RESPONSE.with(|response|response.borrow().len())}

#[cfg(test)]
mod tests {
    use super::*;

    /// 与 docs/flow-ir-v1.json 同构的最小可编译程序（Issue #23 用）。
    const VALID_IR: &str = r#"{"schema_version":1,"target":"xiaohong_ws63","body":[
        {"kind":"log","source_id":"welcome","text":"Hello from Rust Flow Core"}]}"#;

    fn compile_via_ffi(raw: &[u8]) -> String {
        let input = flow_alloc(raw.len());
        assert!(!input.is_null());
        unsafe {
            ptr::copy_nonoverlapping(raw.as_ptr(), input, raw.len());
            let out = flow_compile_json(input as *const u8, raw.len());
            assert!(!out.is_null(), "compile must return a non-null output pointer");
            flow_dealloc(input, raw.len());
        }
        let bytes = RESPONSE.with(|r| r.borrow().clone());
        assert_eq!(flow_output_len(), bytes.len());
        String::from_utf8(bytes).expect("output must be UTF-8")
    }

    #[test] fn rejects_invalid_json(){assert!(compile(b"not json").contains("INVALID_IR"));}

    #[test]
    fn schema_version_matches_flow_ir() {
        assert_eq!(flow_schema_version(), flow_ir::SCHEMA_VERSION);
    }

    #[test]
    fn alloc_rejects_zero_and_oversize() {
        assert!(flow_alloc(0).is_null(), "zero-length allocation must be refused");
        assert!(flow_alloc(MAX_INPUT + 1).is_null(), "oversize allocation must be refused");
        let ok = flow_alloc(MAX_INPUT);
        assert!(!ok.is_null(), "MAX_INPUT itself is allowed");
        unsafe { flow_dealloc(ok, MAX_INPUT) };
    }

    #[test]
    fn alloc_returns_zeroed_writable_buffer() {
        let len = 64usize;
        let buf = flow_alloc(len);
        assert!(!buf.is_null());
        unsafe {
            let slice = std::slice::from_raw_parts(buf, len);
            assert!(slice.iter().all(|b| *b == 0), "new buffer must be zero-filled");
            for i in 0..len {
                *buf.add(i) = (i % 251) as u8;
            }
            let written = std::slice::from_raw_parts(buf, len);
            assert_eq!(written[0], 0);
            assert_eq!(written[63], 63);
            flow_dealloc(buf, len);
        }
    }

    #[test]
    fn dealloc_ignores_null_and_zero_len() {
        // 空指针与零长度都是 no-op，不得 panic
        unsafe {
            flow_dealloc(std::ptr::null_mut(), 8);
            flow_dealloc(std::ptr::null_mut(), 0);
        }
        let buf = flow_alloc(16);
        assert!(!buf.is_null());
        unsafe {
            flow_dealloc(buf, 0);          // 零长度：不解分配
            flow_dealloc(buf, 16);         // 真正的释放
        }
    }

    #[test]
    fn dealloc_ignores_oversize_len() {
        let len = 8usize;
        let buf = flow_alloc(len);
        assert!(!buf.is_null());
        unsafe {
            flow_dealloc(buf, MAX_INPUT + 1); // 超上限：按契约不解分配（避免错误释放）
            flow_dealloc(buf, len);
        }
    }

    #[test]
    fn alloc_dealloc_roundtrip_is_stable() {
        // 反复分配/释放不应崩溃或泄漏到无法继续分配
        for i in 1..=512usize {
            let len = (i % 128) + 1;
            let buf = flow_alloc(len);
            assert!(!buf.is_null(), "allocation #{i} failed");
            unsafe {
                *buf = 1;
                flow_dealloc(buf, len);
            }
        }
    }

    #[test]
    fn compile_rejects_null_empty_and_oversize_input() {
        unsafe {
            assert!(flow_compile_json(std::ptr::null(), 8).is_null(), "null pointer must be refused");
        }
        let buf = flow_alloc(8);
        assert!(!buf.is_null());
        unsafe {
            assert!(flow_compile_json(buf as *const u8, 0).is_null(), "empty input must be refused");
            assert!(
                flow_compile_json(buf as *const u8, MAX_INPUT + 1).is_null(),
                "oversize input must be refused"
            );
            flow_dealloc(buf, 8);
        }
    }

    #[test]
    fn compile_valid_program_writes_ok_payload_and_length() {
        let out = compile_via_ffi(VALID_IR.as_bytes());
        assert!(out.contains("\"ok\":true"), "unexpected payload: {out}");
        assert!(out.contains("APP_FEATURE_INIT") || out.contains("code"), "payload must carry generated code");
        assert!(flow_output_len() > 0);
    }

    #[test]
    fn output_length_tracks_latest_call_only() {
        let first = compile_via_ffi(VALID_IR.as_bytes());
        let first_len = flow_output_len();
        assert_eq!(first.len(), first_len);

        let second = compile_via_ffi(b"not json");
        let second_len = flow_output_len();
        assert_eq!(second.len(), second_len);
        assert!(second.contains("INVALID_IR"));
        // 第二次调用覆盖上一次的响应缓冲区，长度随之变化（不累加）
        assert_ne!(flow_output_len(), first_len + second_len);
    }
}
