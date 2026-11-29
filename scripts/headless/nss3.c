#include <stdint.h>

void* CERT_CreateSubjectCertList(void) { return 0; }
void* CERT_DestroyCertList(void) { return 0; }
void* CERT_DestroyCertificate(void) { return 0; }
void* CERT_DupCertificate(void) { return 0; }
void* CERT_FindCertByDERCert(void) { return 0; }
void* CERT_GetCertTrust(void) { return 0; }
void* CERT_GetDefaultCertDB(void) { return 0; }
void* CERT_IsUserCert(void) { return 0; }
void* NSS_InitReadWrite(void) { return 0; }
void* NSS_NoDB_Init(void) { return 0; }
void* NSS_VersionCheck(void) { return 0; }
void* PK11_DestroyGenericObjects(void) { return 0; }
void* PK11_FindCertInSlot(void) { return 0; }
void* PK11_FindGenericObjects(void) { return 0; }
void* PK11_FreeSlot(void) { return 0; }
void* PK11_GetInternalKeySlot(void) { return 0; }
void* PK11_GetModule(void) { return 0; }
void* PK11_GetNextGenericObject(void) { return 0; }
void* PK11_GetTokenName(void) { return 0; }
void* PK11_HasAttributeSet(void) { return 0; }
void* PK11_HasRootCerts(void) { return 0; }
void* PK11_InitPin(void) { return 0; }
void* PK11_IsPresent(void) { return 0; }
void* PK11_ListCerts(void) { return 0; }
void* PK11_NeedUserInit(void) { return 0; }
void* PK11_ReadRawAttribute(void) { return 0; }
void* PK11_ReferenceSlot(void) { return 0; }
void* PK11_SetPasswordFunc(void) { return 0; }
void* SECITEM_AllocItem(void) { return 0; }
void* SECITEM_FreeItem(void) { return 0; }
void* SECMOD_DestroyModule(void) { return 0; }
void* SECMOD_GetDefaultModuleList(void) { return 0; }
void* SECMOD_GetDefaultModuleListLock(void) { return 0; }
void* SECMOD_GetReadLock(void) { return 0; }
void* SECMOD_LoadUserModule(void) { return 0; }
void* SECMOD_ReleaseReadLock(void) { return 0; }
__asm__(".symver CERT_CreateSubjectCertList,CERT_CreateSubjectCertList@NSS_3.4");
__asm__(".symver PK11_HasRootCerts,PK11_HasRootCerts@NSS_3.4");
__asm__(".symver SECMOD_LoadUserModule,SECMOD_LoadUserModule@NSS_3.4");
__asm__(".symver CERT_DestroyCertList,CERT_DestroyCertList@NSS_3.2");
__asm__(".symver CERT_DestroyCertificate,CERT_DestroyCertificate@NSS_3.2");
__asm__(".symver CERT_DupCertificate,CERT_DupCertificate@NSS_3.2");
__asm__(".symver CERT_FindCertByDERCert,CERT_FindCertByDERCert@NSS_3.2");
__asm__(".symver CERT_GetCertTrust,CERT_GetCertTrust@NSS_3.2");
__asm__(".symver CERT_GetDefaultCertDB,CERT_GetDefaultCertDB@NSS_3.2");
__asm__(".symver NSS_InitReadWrite,NSS_InitReadWrite@NSS_3.2");
__asm__(".symver NSS_NoDB_Init,NSS_NoDB_Init@NSS_3.2");
__asm__(".symver NSS_VersionCheck,NSS_VersionCheck@NSS_3.2");
__asm__(".symver PK11_FindCertInSlot,PK11_FindCertInSlot@NSS_3.2");
__asm__(".symver PK11_FreeSlot,PK11_FreeSlot@NSS_3.2");
__asm__(".symver PK11_GetInternalKeySlot,PK11_GetInternalKeySlot@NSS_3.2");
__asm__(".symver PK11_GetTokenName,PK11_GetTokenName@NSS_3.2");
__asm__(".symver PK11_InitPin,PK11_InitPin@NSS_3.2");
__asm__(".symver PK11_IsPresent,PK11_IsPresent@NSS_3.2");
__asm__(".symver PK11_ListCerts,PK11_ListCerts@NSS_3.2");
__asm__(".symver PK11_NeedUserInit,PK11_NeedUserInit@NSS_3.2");
__asm__(".symver PK11_SetPasswordFunc,PK11_SetPasswordFunc@NSS_3.2");
__asm__(".symver SECITEM_AllocItem,SECITEM_AllocItem@NSS_3.2");
__asm__(".symver SECITEM_FreeItem,SECITEM_FreeItem@NSS_3.2");
__asm__(".symver CERT_IsUserCert,CERT_IsUserCert@NSS_3.6");
__asm__(".symver PK11_DestroyGenericObjects,PK11_DestroyGenericObjects@NSS_3.9.2");
__asm__(".symver PK11_FindGenericObjects,PK11_FindGenericObjects@NSS_3.9.2");
__asm__(".symver PK11_GetNextGenericObject,PK11_GetNextGenericObject@NSS_3.9.2");
__asm__(".symver PK11_ReadRawAttribute,PK11_ReadRawAttribute@NSS_3.9.2");
__asm__(".symver PK11_GetModule,PK11_GetModule@NSS_3.3");
__asm__(".symver PK11_ReferenceSlot,PK11_ReferenceSlot@NSS_3.3");
__asm__(".symver SECMOD_DestroyModule,SECMOD_DestroyModule@NSS_3.3");
__asm__(".symver SECMOD_GetDefaultModuleList,SECMOD_GetDefaultModuleList@NSS_3.3");
__asm__(".symver SECMOD_GetDefaultModuleListLock,SECMOD_GetDefaultModuleListLock@NSS_3.3");
__asm__(".symver SECMOD_GetReadLock,SECMOD_GetReadLock@NSS_3.3");
__asm__(".symver SECMOD_ReleaseReadLock,SECMOD_ReleaseReadLock@NSS_3.3");
__asm__(".symver PK11_HasAttributeSet,PK11_HasAttributeSet@NSS_3.30");
