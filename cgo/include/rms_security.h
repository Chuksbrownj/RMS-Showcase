#ifndef RMS_SECURITY_H
#define RMS_SECURITY_H

#include <stdint.h>
#include <stdbool.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    bool    valid;
    char    role[64];
    int64_t exp;
} RmsJwtResult;

typedef struct {
    bool   ok;
    char   output[4096];
    size_t output_len;
} RmsSanitizeResult;

typedef struct {
    bool   ok;
    char   signature[256];
    size_t sig_len;
} RmsSignResult;

RmsJwtResult      rms_validate_jwt(const char* token, size_t token_len);
RmsSanitizeResult rms_sanitize_input(const char* input, size_t input_len);
RmsSignResult     rms_sign_transaction(const uint8_t* payload, size_t payload_len);

void rms_free_string(char* ptr);

#ifdef __cplusplus
}
#endif

#endif /* RMS_SECURITY_H */
