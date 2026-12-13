import { rm, mkdir, cp, readFile, writeFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const root=fileURLToPath(new URL('../',import.meta.url));
const dist=path.join(root,'dist');
await rm(dist,{recursive:true,force:true});await mkdir(dist,{recursive:true});
for(const entry of ['index.html','style.css','assets','src'])await cp(path.join(root,entry),path.join(dist,entry),{recursive:true});
const redirects={ 'login.html':'#login','register.html':'#register','dashboard.html':'#account','landlord_tenant.html':'#write','landlord_tenant_search.html':'#explore','contractor_customer.html':'#write','contractor_customer_search.html':'#explore' };
for(const [file,hash] of Object.entries(redirects)){const html=`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>RentRemark</title><script>location.replace('index.html'+location.search+'${hash}')</script><p>This page has moved. <a href="index.html${hash}">Continue to RentRemark</a>.</p></html>`;await writeFile(path.join(root,file),html);await writeFile(path.join(dist,file),html);}
await writeFile(path.join(dist,'.nojekyll'),'');
console.log('RentRemark client built in dist/. Server code and private configuration are excluded.');
