/*
 * glibc rtld-audit(7) isolation shim for Electron Linux utility processes using sharp.
 *
 * On Linux, Electron dynamically links the host system's libglib-2.0.so.0 and
 * libgobject-2.0.so.0 into the global symbol namespace, while sharp's prebuilt
 * libvips-cpp.so statically embeds its own GLib/GObject runtime (compiled with
 * -Bsymbolic-functions). Without symbol isolation, sharp's PLT calls to
 * g_object_ref / g_object_unref / g_free / g_malloc / g_log_set_handler /
 * g_signal_connect_data / g_utf8_validate resolve to the host system's GLib
 * instead of libvips-cpp.so's embedded copy, causing an immediate SIGSEGV.
 *
 * RTLD_DEEPBIND cannot be used because Electron overrides malloc/free with
 * PartitionAlloc, and deep-binding libvips-cpp.so splits allocations across
 * PartitionAlloc and glibc's allocator.
 *
 * This audit library intercepts only PLT symbol bindings originating from
 * sharp-linux*.node or libvips-cpp.so* that would otherwise resolve to a
 * non-core host shared library (such as libglib-2.0.so.0 or libgobject-2.0.so.0)
 * and redirects them to libvips-cpp.so's own exported definition, while leaving
 * allocator, C/C++ runtime, and Node-API bindings untouched.
 */

#define _GNU_SOURCE
#include <elf.h>
#include <link.h>
#include <stddef.h>
#include <stdint.h>

#if !defined(__linux__) || !defined(__LP64__)
#error "linux-sharp-audit.c targets 64-bit Linux ELF"
#endif

#define AUDIT_EXPORT __attribute__((visibility("default")))

enum {
  COOKIE_CORE = 0,
  COOKIE_SHARP = 1,
  COOKIE_VIPS = 2,
  COOKIE_EXTERNAL = 3,
};

static Elf64_Addr vips_l_addr = 0;
static const Elf64_Sym *vips_symtab = NULL;
static const char *vips_strtab = NULL;
static const uint32_t *vips_gnu_hash = NULL;
static const uint32_t *vips_sysv_hash = NULL;
static int vips_ready = 0;

static int cstr_eq(const char *a, const char *b) {
  while (*a != '\0' && *a == *b) {
    ++a;
    ++b;
  }
  return *a == *b;
}

static int cstr_starts_with(const char *s, const char *prefix) {
  while (*prefix != '\0') {
    if (*s != *prefix) return 0;
    ++s;
    ++prefix;
  }
  return 1;
}

static int cstr_ends_with(const char *s, const char *suffix) {
  size_t s_len = 0;
  size_t suf_len = 0;
  while (s[s_len] != '\0') ++s_len;
  while (suffix[suf_len] != '\0') ++suf_len;
  if (suf_len > s_len) return 0;
  return cstr_eq(s + (s_len - suf_len), suffix);
}

static const char *cstr_basename(const char *path) {
  if (path == NULL) return "";
  const char *base = path;
  for (const char *p = path; *p != '\0'; ++p) {
    if (*p == '/') base = p + 1;
  }
  return base;
}

static int is_core_runtime_lib(const char *base) {
  if (base[0] == '\0') return 1;
  return cstr_starts_with(base, "libc.so")
      || cstr_starts_with(base, "libm.so")
      || cstr_starts_with(base, "libdl.so")
      || cstr_starts_with(base, "libpthread.so")
      || cstr_starts_with(base, "librt.so")
      || cstr_starts_with(base, "libresolv.so")
      || cstr_starts_with(base, "libgcc_s.so")
      || cstr_starts_with(base, "libstdc++.so")
      || cstr_starts_with(base, "ld-linux")
      || cstr_starts_with(base, "linux-vdso")
      || cstr_starts_with(base, "tungstn-sharp-audit.so");
}

static uintptr_t resolve_dyn_ptr(Elf64_Addr l_addr, Elf64_Addr d_ptr) {
  if (l_addr != 0 && d_ptr < l_addr) {
    return (uintptr_t)(l_addr + d_ptr);
  }
  return (uintptr_t)d_ptr;
}

static void parse_vips_dynamic(struct link_map *map) {
  if (__atomic_load_n(&vips_ready, __ATOMIC_ACQUIRE) != 0) {
    return;
  }
  if (map == NULL || map->l_ld == NULL) {
    return;
  }

  const Elf64_Sym *symtab = NULL;
  const char *strtab = NULL;
  const uint32_t *gnu_hash = NULL;
  const uint32_t *sysv_hash = NULL;

  for (const Elf64_Dyn *d = map->l_ld; d->d_tag != DT_NULL; ++d) {
    switch (d->d_tag) {
      case DT_SYMTAB:
        symtab = (const Elf64_Sym *)resolve_dyn_ptr(map->l_addr, d->d_un.d_ptr);
        break;
      case DT_STRTAB:
        strtab = (const char *)resolve_dyn_ptr(map->l_addr, d->d_un.d_ptr);
        break;
      case DT_GNU_HASH:
        gnu_hash = (const uint32_t *)resolve_dyn_ptr(map->l_addr, d->d_un.d_ptr);
        break;
      case DT_HASH:
        sysv_hash = (const uint32_t *)resolve_dyn_ptr(map->l_addr, d->d_un.d_ptr);
        break;
      default:
        break;
    }
  }

  if (symtab == NULL || strtab == NULL || (gnu_hash == NULL && sysv_hash == NULL)) {
    return;
  }

  vips_l_addr = map->l_addr;
  vips_symtab = symtab;
  vips_strtab = strtab;
  vips_gnu_hash = gnu_hash;
  vips_sysv_hash = sysv_hash;
  __atomic_store_n(&vips_ready, 1, __ATOMIC_RELEASE);
}

static uint32_t gnu_hash_name(const char *s) {
  uint32_t h = 5381U;
  for (const unsigned char *p = (const unsigned char *)s; *p != '\0'; ++p) {
    h = (h << 5) + h + (uint32_t)(*p);
  }
  return h;
}

static uint32_t sysv_hash_name(const char *s) {
  uint32_t h = 0U;
  for (const unsigned char *p = (const unsigned char *)s; *p != '\0'; ++p) {
    h = (h << 4) + (uint32_t)(*p);
    uint32_t g = h & 0xf0000000U;
    if (g != 0U) {
      h ^= g >> 24;
    }
    h &= ~g;
  }
  return h;
}

static int is_redirectable_symbol(const Elf64_Sym *s) {
  if (s->st_shndx == SHN_UNDEF || s->st_shndx >= SHN_LORESERVE) {
    return 0;
  }
  unsigned char bind = ELF64_ST_BIND(s->st_info);
  if (bind == STB_LOCAL) {
    return 0;
  }
  unsigned char type = ELF64_ST_TYPE(s->st_info);
  return type == STT_FUNC || type == STT_OBJECT;
}

static uintptr_t lookup_vips_symbol_gnu(const char *name) {
  uint32_t nbuckets = vips_gnu_hash[0];
  uint32_t symoffset = vips_gnu_hash[1];
  uint32_t bloom_size = vips_gnu_hash[2];
  uint32_t bloom_shift = vips_gnu_hash[3];
  if (nbuckets == 0U || bloom_size == 0U) {
    return 0;
  }

  const uint64_t *bloom = (const uint64_t *)&vips_gnu_hash[4];
  const uint32_t *buckets = (const uint32_t *)&bloom[bloom_size];
  const uint32_t *chain = &buckets[nbuckets];

  uint32_t h = gnu_hash_name(name);
  uint64_t word = bloom[(h / 64U) % bloom_size];
  uint64_t mask = (1ULL << (h % 64U)) | (1ULL << (((uint64_t)h >> (bloom_shift & 63U)) % 64U));
  if ((word & mask) != mask) {
    return 0;
  }

  uint32_t idx = buckets[h % nbuckets];
  if (idx < symoffset) {
    return 0;
  }

  for (;; ++idx) {
    uint32_t ch = chain[idx - symoffset];
    if ((ch | 1U) == (h | 1U)) {
      const Elf64_Sym *s = &vips_symtab[idx];
      if (is_redirectable_symbol(s) && cstr_eq(vips_strtab + s->st_name, name)) {
        return (uintptr_t)(vips_l_addr + s->st_value);
      }
    }
    if ((ch & 1U) != 0U) {
      break;
    }
  }
  return 0;
}

static uintptr_t lookup_vips_symbol_sysv(const char *name) {
  uint32_t nbucket = vips_sysv_hash[0];
  uint32_t nchain = vips_sysv_hash[1];
  if (nbucket == 0U || nchain == 0U) {
    return 0;
  }
  const uint32_t *buckets = &vips_sysv_hash[2];
  const uint32_t *chains = &buckets[nbucket];

  uint32_t h = sysv_hash_name(name);
  uint32_t idx = buckets[h % nbucket];
  for (uint32_t steps = 0U; idx != STN_UNDEF && idx < nchain && steps < nchain; ++steps) {
    const Elf64_Sym *s = &vips_symtab[idx];
    if (is_redirectable_symbol(s) && cstr_eq(vips_strtab + s->st_name, name)) {
      return (uintptr_t)(vips_l_addr + s->st_value);
    }
    idx = chains[idx];
  }
  return 0;
}

static uintptr_t lookup_vips_symbol(const char *name) {
  if (__atomic_load_n(&vips_ready, __ATOMIC_ACQUIRE) == 0 || name == NULL || name[0] == '\0') {
    return 0;
  }
  if (vips_gnu_hash != NULL) {
    return lookup_vips_symbol_gnu(name);
  }
  if (vips_sysv_hash != NULL) {
    return lookup_vips_symbol_sysv(name);
  }
  return 0;
}

AUDIT_EXPORT unsigned int la_version(unsigned int version) {
  if (version == 0U) {
    return 0U;
  }
  return version < LAV_CURRENT ? version : LAV_CURRENT;
}

AUDIT_EXPORT unsigned int la_objopen(struct link_map *map, Lmid_t lmid, uintptr_t *cookie) {
  if (cookie == NULL) {
    return 0;
  }
  if (lmid != LM_ID_BASE || map == NULL) {
    *cookie = COOKIE_CORE;
    return 0;
  }

  const char *base = cstr_basename(map->l_name);
  if (cstr_starts_with(base, "libvips-cpp.so")) {
    parse_vips_dynamic(map);
    *cookie = COOKIE_VIPS;
    return LA_FLG_BINDFROM;
  }
  if (cstr_starts_with(base, "sharp-linux") && cstr_ends_with(base, ".node")) {
    *cookie = COOKIE_SHARP;
    return LA_FLG_BINDFROM;
  }
  if (is_core_runtime_lib(base)) {
    *cookie = COOKIE_CORE;
    return 0;
  }

  *cookie = COOKIE_EXTERNAL;
  return LA_FLG_BINDTO;
}

AUDIT_EXPORT unsigned int la_objclose(uintptr_t *cookie) {
  if (cookie != NULL && *cookie == COOKIE_VIPS) {
    __atomic_store_n(&vips_ready, 0, __ATOMIC_RELEASE);
  }
  return 0;
}

AUDIT_EXPORT uintptr_t la_symbind64(
    Elf64_Sym *sym,
    unsigned int ndx,
    uintptr_t *refcook,
    uintptr_t *defcook,
    unsigned int *flags,
    const char *symname) {
  (void)ndx;
  if (flags != NULL) {
    *flags |= LA_SYMB_NOPLTENTER | LA_SYMB_NOPLTEXIT;
  }
  if (refcook != NULL && defcook != NULL
      && (*refcook == COOKIE_SHARP || *refcook == COOKIE_VIPS)
      && *defcook == COOKIE_EXTERNAL
      && symname != NULL) {
    uintptr_t redirected = lookup_vips_symbol(symname);
    if (redirected != 0) {
      return redirected;
    }
  }
  return sym->st_value;
}
