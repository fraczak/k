#include <stdint.h>
#include <stdio.h>
#include <string.h>

uint8_t *uvm_prepare(uint32_t size);
int uvm_run(void);
int uvm_run_trusted(void);
uint8_t *uvm_output(void);
uint32_t uvm_output_size(void);
uint32_t uvm_stat_heap_allocs(void);
uint32_t uvm_stat_heap_reuses(void);
uint32_t uvm_stat_packed_allocs(void);
uint32_t uvm_stat_split_hits(void);
uint32_t uvm_stat_cont_pushes(void);
uint32_t uvm_stat_kernel_calls(void);
int32_t  uvm_live_rc_objects(void);

static uint32_t read_u32_be(const uint8_t *b) {
  return ((uint32_t)b[0] << 24) | ((uint32_t)b[1] << 16) | ((uint32_t)b[2] << 8) | (uint32_t)b[3];
}

static int write_u32_be(uint32_t v) {
  uint8_t b[4] = { (uint8_t)(v >> 24), (uint8_t)(v >> 16), (uint8_t)(v >> 8), (uint8_t)v };
  return fwrite(b, 1, 4, stdout) == 4;
}

static int read_exact(uint8_t *dst, size_t n) {
  size_t off = 0;
  while (off < n) {
    size_t r = fread(dst + off, 1, n - off, stdin);
    if (r == 0) return 0;
    off += r;
  }
  return 1;
}

int main(int argc, char **argv) {
  int default_trusted = 0;
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--trusted") == 0) default_trusted = 1;
  }
  uint8_t hdr[4];
  for (;;) {
    size_t r = fread(hdr, 1, 4, stdin);
    if (r == 0) return ferror(stdin) ? 1 : 0;
    if (r != 4) {
      if (!read_exact(hdr + r, 4 - r)) return 1;
    }
    uint32_t raw_hdr = read_u32_be(hdr);
    int trusted = default_trusted || ((raw_hdr & 0x80000000u) != 0u);
    uint32_t size = raw_hdr & 0x7FFFFFFFu;
    uint8_t *in_buf = uvm_prepare(size);
    if (!in_buf || (size > 0 && !read_exact(in_buf, size))) return 1;

    int status = trusted ? uvm_run_trusted() : uvm_run();
    uint32_t out_len = (status == 0) ? uvm_output_size() : 0u;

    uint32_t words[8] = {
      (uint32_t)status,
      uvm_stat_heap_allocs(),
      uvm_stat_heap_reuses(),
      uvm_stat_packed_allocs(),
      uvm_stat_split_hits(),
      uvm_stat_cont_pushes(),
      uvm_stat_kernel_calls(),
      (uint32_t)uvm_live_rc_objects()
    };

    if (!write_u32_be(out_len + (uint32_t)sizeof(words))) return 1;
    for (unsigned i = 0; i < 8; i++) {
      if (!write_u32_be(words[i])) return 1;
    }
    if ((out_len > 0u && fwrite(uvm_output(), 1, out_len, stdout) != out_len) || fflush(stdout) != 0) {
      return 1;
    }
  }
}
