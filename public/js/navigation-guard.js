(function () {
  'use strict';
  const baselines = new WeakMap();
  const dirty = new Set();
  const savers = new Map();
  const pendingSaves = new Map();
  let current = null, renderView = null, restoring = false, bypass = false;
  let pendingDialog = null, saveContext = null, lastForm = null, lastInteraction = 0;
  const snapshot = form => JSON.stringify(Array.from(form.querySelectorAll('input,select,textarea')).filter(field =>
    !['button','submit','reset','hidden'].includes(field.type) && !field.readOnly
  ).map(field => [field.name || field.id, field.type === 'checkbox' || field.type === 'radio' ? field.checked : field.type === 'file' ? Array.from(field.files || []).map(file => `${file.name}:${file.size}:${file.lastModified}`) : field.value]));
  // Navigation must never interrupt normal work with a false "Unsaved
  // changes" dialog. Operational screens save through their own backend
  // actions/auto-save and stay mounted while switching views. A guard is now
  // deliberately opt-in for a future form that has a real draft workflow.
  const protect = form => form
    && form.dataset.unsavedGuard === 'on'
    && !/^(barcodeScanForm|manualScanForm|localPartForm)$/i.test(form.id || '')
    && !/filter|search|login|resetPassword|license/i.test(form.id || '');
  const activeForms = () => Array.from(new Set([...dirty,...Array.from(pendingSaves).filter(([,pending])=>pending()).map(([form])=>form)])).filter(form => {
    if (!form.isConnected) { dirty.delete(form); return false; }
    if (pendingSaves.get(form)?.()) return true;
    if (snapshot(form) === baselines.get(form)) { dirty.delete(form); return false; }
    return true;
  });
  function markClean(form) { if (form) { baselines.set(form, snapshot(form)); dirty.delete(form); } }
  function restoreSnapshot(form, saved) {
      const original = JSON.parse(saved || '[]');
      const fields = Array.from(form.querySelectorAll('input,select,textarea')).filter(field => !['button','submit','reset','hidden'].includes(field.type) && !field.readOnly);
      original.forEach((entry,index) => { const field=fields[index]; if (!field) return;
        if (['checkbox','radio'].includes(field.type)) field.checked=entry[1];
        else if (field.type === 'file') field.value=''; else field.value=entry[1];
      });
  }
  function discard() {
    activeForms().forEach(form => {
      restoreSnapshot(form, baselines.get(form));
      markClean(form);
    });
  }
  function modal() {
    let node = document.getElementById('unsavedWorkDialog');
    if (node) return node;
    node = document.createElement('dialog'); node.id='unsavedWorkDialog';
    node.style.cssText='position:fixed;inset:0;background:#0008;z-index:99999;display:none;align-items:center;justify-content:center;padding:20px';
    node.innerHTML='<section role="dialog" aria-modal="true" aria-labelledby="unsavedWorkTitle" style="background:white;color:#172b40;border-radius:12px;padding:24px;max-width:560px;width:100%;box-shadow:0 12px 50px #0005"><h2 id="unsavedWorkTitle" style="margin-top:0">Unsaved changes</h2><p>You have unsaved changes. Do you want to leave this page?</p><p data-error role="alert" style="color:#b42318"></p><div style="display:flex;gap:10px;flex-wrap:wrap"><button type="button" data-choice="stay">Stay on Page</button><button type="button" data-choice="discard">Leave Without Saving</button><button type="button" data-choice="save">Save &amp; Leave</button></div></section>';
    node.addEventListener('cancel',event=>{event.preventDefault();if(!pendingDialog?.busy){hideModal(node);pendingDialog=null;}});
    document.body.appendChild(node); return node;
  }
  function hideModal(node) {if(node.open) node.close();node.style.display='none';}
  function beginSave(form) {
    const context={form, before:snapshot(form), pending:0, writes:0, failures:[], touched:Date.now()};
    saveContext=context; return context;
  }
  function trackRequest(path, options, promise) {
    const write = /^(POST|PUT|PATCH|DELETE)$/i.test(options?.method || 'GET')
      && !/\/auth\/|heartbeat|resolve|verify|duplicate-check|smart-bin-check|validate|calculate|preview|check-duplicate/.test(path);
    if (!write) return promise;
    let context=saveContext;
    if (!context) return promise;
    context.pending++; context.touched=Date.now();
    return Promise.resolve(promise).then(data=>{
      if (data?.success === false) context.failures.push(new Error(data.message || 'The entry has not been saved.'));
      else context.writes++;
      return data;
    }).catch(error=>{ context.failures.push(error); throw error; }).finally(()=>{
      context.pending--; context.touched=Date.now();
      setTimeout(()=>{
        if (saveContext===context && !pendingDialog && !context.pending && !context.failures.length && context.writes) {
          // New keystrokes during a save remain dirty. A reset is handled by
          // the form reset listener or the explicit save adapter.
          if (snapshot(context.form)===context.before) markClean(context.form);
          saveContext=null;
        }
      },500);
    });
  }
  async function saveForm(form) {
    if (form.dataset.submitting==='true' || form.dataset.navigationSaving==='true') throw new Error('A save is already running. Wait for it to finish.');
    if (pendingSaves.get(form)?.()) throw new Error('A scan is still saving. Wait for it to finish before leaving.');
    if (form.reportValidity && !form.reportValidity()) throw new Error('Complete the required fields before leaving.');
    const context=beginSave(form); form.dataset.navigationSaving='true';
    try {
      const save=savers.get(form.id);
      if (save) await save(form);
      else if (typeof form.requestSubmit==='function') form.requestSubmit();
      else throw new Error('Save this form using its Save button, then try again.');
      const limit=Date.now()+45000;
      while(Date.now()<limit) {
        if (context.failures.length) throw context.failures[0];
        if (context.writes && !context.pending && Date.now()-context.touched>600) { markClean(form); return; }
        if (!context.pending && !context.writes && Date.now()-context.touched>2500) throw new Error('No successful save was confirmed. Complete any open save dialog or use the form’s Save button.');
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      throw new Error('Save has not completed. Your entries are still on this page.');
    } catch(error) {
      // Some legacy handlers clear their fields after reporting an error.
      // Restore the submitted values before returning control to the user.
      restoreSnapshot(form, context.before);dirty.add(form);throw error;
    } finally { delete form.dataset.navigationSaving; if(saveContext===context) saveContext=null; }
  }
  function confirmLeave(action) {
    if (pendingDialog) return;
    if (!activeForms().length) { action(); return; }
    const node=modal(), previousFocus=document.activeElement;
    node.style.display='flex'; if(node.showModal && !node.open) node.showModal();node.querySelector('[data-error]').textContent='';
    pendingDialog={action}; node.querySelector('[data-choice="stay"]').focus();
    node.onclick=async event=>{
      const choice=event.target.closest('[data-choice]')?.dataset.choice;
      if (!choice || pendingDialog?.busy) return;
      if(choice==='stay') { hideModal(node);pendingDialog=null;previousFocus?.focus?.();return; }
      if(choice==='save') {
        pendingDialog.busy=true;
        node.querySelectorAll('button').forEach(button=>button.disabled=true);
        try { for(const form of activeForms()) if(activeForms().includes(form)) await saveForm(form); }
        catch(error) { node.querySelector('[data-error]').textContent=error.message;pendingDialog.busy=false;node.querySelectorAll('button').forEach(button=>button.disabled=false);return; }
      } else {
        if(Array.from(pendingSaves.values()).some(pending=>pending())) {
          node.querySelector('[data-error]').textContent='A scan is still saving. Wait for it to finish before leaving.';return;
        }
        discard();
      }
      node.querySelectorAll('button').forEach(button=>button.disabled=false);
      hideModal(node);pendingDialog=null; bypass=true;
      try { action(); } finally { bypass=false; }
    };
  }
  function urlFor(view) { const url=new URL(location.href);url.searchParams.set('view',view);return url.pathname+url.search+url.hash; }
  function commitView(view, render) {
    if (!current) {
      renderView=render;
      const prior=history.state?.dakshNavigation;
      if (prior) current={...prior,view};
      else {
        const session=String(Date.now());
        history.replaceState({...history.state,dakshNavigation:{session,index:0,view:'dashboard'}},'',urlFor('dashboard'));
        current={session,index:1,view};history.pushState({dakshNavigation:current},'',urlFor(view));return;
      }
      history.replaceState({...history.state,dakshNavigation:current},'',urlFor(view));return;
    }
    if(restoring || current.view===view) return;
    current={...current,index:current.index+1,view};
    history.pushState({dakshNavigation:current},'',urlFor(view));
  }
  function guardView(view, action) {
    if (!bypass && current && current.view!==view && activeForms().length) {confirmLeave(action);return true;} return false;
  }
  let restoringPosition=false, targetAfterRestore=null;
  window.addEventListener('popstate', event=>{
    if(!current) return;
    if(restoringPosition) {
      restoringPosition=false;
      const target=targetAfterRestore;targetAfterRestore=null;
      if(target) confirmLeave(()=>history.go(target.index-current.index));
      return;
    }
    const target=event.state?.dakshNavigation;
    if(!target || target.session!==current.session) {
      restoring=true;try {renderView?.('dashboard');} finally {restoring=false;}
      return;
    }
    if(activeForms().length) {
      targetAfterRestore=target;restoringPosition=true;history.go(current.index-target.index);return;
    }
    current=target;restoring=true;
    try { renderView?.(target.view || 'dashboard'); } finally {restoring=false;}
  });
  document.addEventListener('focusin',event=>{
    const form=event.target.closest?.('form,[data-unsaved-work]');
    if(protect(form) && !dirty.has(form)) baselines.set(form,snapshot(form));
  },true);
  const onEdit=event=>{
    const form=event.target.closest?.('form,[data-unsaved-work]');
    if(!protect(form)) return;
    if(!baselines.has(form)) baselines.set(form,snapshot(form));
    if(snapshot(form)!==baselines.get(form)) dirty.add(form); else dirty.delete(form);
    lastForm=form;lastInteraction=Date.now();
  };
  document.addEventListener('input',onEdit,true);document.addEventListener('change',onEdit,true);
  document.addEventListener('submit',event=>{if(protect(event.target)){lastForm=event.target;lastInteraction=Date.now();if(!saveContext || (!saveContext.pending && !pendingDialog)) beginSave(event.target);}},true);
  document.addEventListener('reset',event=>{
    const context=saveContext;
    setTimeout(()=>{if(context && (context.pending || context.failures.length || pendingDialog)) return;markClean(event.target);},0);
  },true);
  document.addEventListener('click',event=>{
    const modeButton=event.target.closest?.('[data-scan-type],[data-mode],[data-subview]');
    if(modeButton && !bypass && activeForms().length) {
      event.preventDefault();event.stopImmediatePropagation();confirmLeave(()=>modeButton.click());return;
    }
    const form=event.target.closest?.('form,[data-unsaved-work]');
    if(protect(form)){
      lastForm=form;lastInteraction=Date.now();
      const button=event.target.closest?.('button');
      if(button && /save|submit|upload|create|update|add/i.test(`${button.id} ${button.textContent}`) && !saveContext && dirty.has(form)) beginSave(form);
    }
    const link=event.target.closest?.('a[href]');
    if(!link || link.target==='_blank' || link.hasAttribute('download') || event.ctrlKey || event.metaKey || bypass) return;
    if(activeForms().length && new URL(link.href,location.href).href!==location.href) {
      event.preventDefault();event.stopImmediatePropagation();confirmLeave(()=>{bypass=true;location.assign(link.href);});
    }
  },true);
  window.addEventListener('beforeunload',event=>{
    if(!bypass && activeForms().length){event.preventDefault();event.returnValue='';}
  });
  // Upload/editor modules also use direct fetch. Observe their result during
  // a form save without sending another request or changing their response.
  if (typeof window.fetch==='function') {
    const originalFetch=window.fetch.bind(window);
    window.fetch=(input,options={})=>{
      const request=originalFetch(input,options);
      const context=saveContext;
      const path=typeof input==='string'?input:input.url || '';
      if(!context || !/\/api\//.test(path) || !/^(POST|PUT|PATCH|DELETE)$/i.test(options.method || input?.method || 'GET')
        || /\/auth\/|heartbeat|resolve|verify|duplicate-check|smart-bin-check|validate|calculate|preview/.test(path)) return request;
      context.pending++;
      return request.then(async response=>{
        const body=await response.clone().json().catch(()=>null);
        if(response.ok && body?.success!==false) context.writes++;
        else context.failures.push(new Error(body?.message || 'The save request failed.'));
        return response;
      },error=>{context.failures.push(error);throw error;}).finally(()=>{
        context.pending--;context.touched=Date.now();
        setTimeout(()=>{
          if(saveContext===context && !pendingDialog && !context.pending && !context.failures.length && context.writes) {
            if(snapshot(context.form)===context.before) markClean(context.form);
            saveContext=null;
          }
        },500);
      });
    };
  }
  function markSaved(form) {
    if(saveContext?.form===form) {saveContext.writes++;saveContext.touched=Date.now();}
    markClean(form);
  }
  window.DAKSH_NAV={commitView,guardView,confirmLeave,markClean,markSaved,trackRequest,registerSave:(id,save)=>savers.set(id,save),registerPending:(form,pending)=>{if(form)pendingSaves.set(form,pending);},hasUnsaved:()=>activeForms().length>0};
})();
