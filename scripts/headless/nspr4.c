#include <stdint.h>

void* PR_GetError(void) { return 0; }
void* PR_GetErrorText(void) { return 0; }
void* PR_GetErrorTextLength(void) { return 0; }
void* PR_GetOSError(void) { return 0; }
void* PR_Init(void) { return 0; }
void* PR_Now(void) { return 0; }
__asm__(".symver PR_GetError,PR_GetError@NSPR_4.0");
__asm__(".symver PR_GetErrorText,PR_GetErrorText@NSPR_4.0");
__asm__(".symver PR_GetErrorTextLength,PR_GetErrorTextLength@NSPR_4.0");
__asm__(".symver PR_GetOSError,PR_GetOSError@NSPR_4.0");
__asm__(".symver PR_Init,PR_Init@NSPR_4.0");
__asm__(".symver PR_Now,PR_Now@NSPR_4.0");
