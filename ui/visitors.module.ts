// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 HULO Global Limited
import { NgModule } from '@angular/core';
import { RouterModule } from '@angular/router';
import { SharedModule } from '@vendure/admin-ui/core';
import { FormsModule } from '@angular/forms';
import { HttpClientModule } from '@angular/common/http';
import { VisitorsComponent } from './components/visitors.component';
import { VisitorsToolsComponent } from './components/visitors-tools.component';

@NgModule({
    imports: [
        SharedModule, FormsModule, HttpClientModule,
        RouterModule.forChild([
            { path: '', pathMatch: 'full', component: VisitorsComponent, data: { breadcrumb: 'Visitors' } },
        ]),
    ],
    declarations: [VisitorsComponent, VisitorsToolsComponent],
})
export class VisitorsModule {}
