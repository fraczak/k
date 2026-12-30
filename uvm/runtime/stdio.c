#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef K_FACTOR_STRUCTURAL
#define uvm_prepare k_prepare
#define uvm_run k_run
#define uvm_run_trusted k_run_trusted
#define uvm_output k_output
#define uvm_output_size k_output_size
#endif

uint8_t *uvm_prepare(uint32_t size);
int uvm_run(void);
int uvm_run_trusted(void);
uint8_t *uvm_output(void);
uint32_t uvm_output_size(void);
void uvm_set_max_bytes(size_t limit);

int main(int argc, char **argv) {
  int trusted = 0;
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--trusted") == 0) {
      trusted = 1;
    } else {
      fprintf(stderr, "uvm: unknown option: %s\n", argv[i]);
      return 2;
    }
  }

  const char *max_mb = getenv("K_MAX_MEMORY_MB");
  if (max_mb && *max_mb) {
    long mb = strtol(max_mb, NULL, 10);
    if (mb > 0) uvm_set_max_bytes((size_t)mb * 1024u * 1024u);
  }

  size_t cap = 4096u, len = 0u;
  uint8_t *raw = (uint8_t *)malloc(cap);
  if (!raw) return 5;
  for (;;) {
    if (len == cap) {
      if (cap > UINT32_MAX / 2u) { free(raw); return 5; }
      cap *= 2u;
      uint8_t *next = (uint8_t *)realloc(raw, cap);
      if (!next) { free(raw); return 5; }
      raw = next;
    }
    size_t n = fread(raw + len, 1, cap - len, stdin);
    len += n;
    if (n == 0u) break;
  }
  if (ferror(stdin)) { free(raw); return 5; }

  uint8_t *in_buf = uvm_prepare((uint32_t)len);
  if (!in_buf) { free(raw); return 5; }
  if (len > 0u) memcpy(in_buf, raw, len);
  free(raw);

  int status = trusted ? uvm_run_trusted() : uvm_run();
  if (status == 1) return 1; /* K partial failure (undefined) */
  if (status != 0) {
    fprintf(stderr, "uvm: malformed k-wire input\n");
    return 2;
  }

  uint32_t out_len = uvm_output_size();
  if ((out_len > 0u && fwrite(uvm_output(), 1, out_len, stdout) != out_len) || fflush(stdout) != 0) {
    return 5;
  }
  return 0;
}
